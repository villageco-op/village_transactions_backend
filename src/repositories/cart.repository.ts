import { eq, lt, and, notInArray, lte, sql, gt, ne, getTableColumns } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { db as defaultDb } from '../db/index.js';
import { cartGroups, cartReservations, produce, users } from '../db/schema.js';
import type { DbClient } from '../db/types.js';
import { BadRequestError, NotFoundError } from '../lib/errors.js';
import type { AddToCartPayload, UpdateCartPayload } from '../schemas/cart.schema.js';

export const cartRepository = {
  db: defaultDb as unknown as DbClient,

  /**
   * Updates the database instance used by the repository.
   * @param newDb - The new database connection or mock instance
   */
  setDb(newDb: DbClient) {
    this.db = newDb;
  },

  /**
   * Finds a reservation by its Id.
   * @param reservationId - The reservation Id
   * @returns The reservation or null
   */
  async findReservationById(reservationId: string) {
    const [reservation] = await this.db
      .select()
      .from(cartReservations)
      .where(and(eq(cartReservations.id, reservationId)))
      .limit(1);

    return reservation ?? null;
  },

  /**
   * Adds an item to the user's cart and creates a soft reservation.
   * Expires 15 minutes from creation.
   *
   * @param buyerId - The ID of the user buying the produce
   * @param data - The parsed payload containing reservation details
   * @returns The newly created cart reservation record
   */
  async addToCart(buyerId: string, data: AddToCartPayload) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);
    const addedQuantity = data.quantityOz.toString();

    const [productLookup] = await this.db
      .select({ id: produce.id })
      .from(produce)
      .where(eq(produce.id, data.productId));

    if (!productLookup) {
      throw new NotFoundError(`Product with ID ${data.productId} not found`);
    }

    return await this.db.transaction(async (tx) => {
      const [productInfo] = await tx
        .select()
        .from(produce)
        .where(eq(produce.id, data.productId))
        .for('update');

      if (!productInfo) {
        throw new NotFoundError(`Product with ID ${data.productId} not found`);
      }

      const resolvedFrequencyDays = data.isSubscription ? productInfo.harvestFrequencyDays : 0;

      let [group] = await tx
        .select()
        .from(cartGroups)
        .where(
          and(
            eq(cartGroups.buyerId, buyerId),
            eq(cartGroups.sellerId, productInfo.sellerId),
            eq(cartGroups.isSubscription, data.isSubscription),
            eq(cartGroups.frequencyDays, resolvedFrequencyDays),
          ),
        );

      if (!group) {
        [group] = await tx
          .insert(cartGroups)
          .values({
            buyerId,
            sellerId: productInfo.sellerId,
            isSubscription: data.isSubscription,
            frequencyDays: resolvedFrequencyDays,
            fulfillmentType: 'pickup',
          })
          .returning();
      }

      await tx
        .delete(cartReservations)
        .where(
          and(
            eq(cartReservations.groupId, group.id),
            eq(cartReservations.productId, data.productId),
            lte(cartReservations.expiresAt, now),
          ),
        );

      const totalReservedOz = await this.getReservedQuantityOz(data.productId, {
        now,
        db: tx,
      });
      const totalInventoryOz = Number(productInfo.totalOzInventory);
      const availableToAddOz = Math.max(0, totalInventoryOz - totalReservedOz);

      if (data.quantityOz > availableToAddOz) {
        throw new BadRequestError(
          `Requested quantity (${data.quantityOz} oz) exceeds available inventory (${availableToAddOz} oz)`,
        );
      }

      const [reservation] = await tx
        .insert(cartReservations)
        .values({
          groupId: group.id,
          buyerId,
          productId: data.productId,
          quantityOz: addedQuantity,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: [cartReservations.groupId, cartReservations.productId],
          set: {
            quantityOz: sql`${cartReservations.quantityOz} + ${addedQuantity}`,
            expiresAt,
          },
        })
        .returning();

      return reservation;
    });
  },

  /**
   * Drops expired reservations automatically, then gets active cart
   * reservations for a buyer, joining produce and seller details.
   * @param buyerId - The ID of the user buying the produce
   * @returns The non expired cart reservations grouped by seller id
   */
  async getActiveCart(buyerId: string) {
    const now = new Date();

    // Delete expired reservations
    await this.db
      .delete(cartReservations)
      .where(and(eq(cartReservations.buyerId, buyerId), lt(cartReservations.expiresAt, now)));

    // Clean up orphaned groups (groups with no active reservations)
    const activeGroupIds = this.db.select({ id: cartReservations.groupId }).from(cartReservations);
    await this.db
      .delete(cartGroups)
      .where(and(eq(cartGroups.buyerId, buyerId), notInArray(cartGroups.id, activeGroupIds)));

    // Fetch cleanly joined active cart data
    const sellerAlias = alias(users, 'seller_users');
    const buyerAlias = alias(users, 'buyer_users');

    const adjustedTotalOzInventory = sql<string>`GREATEST(0, (${produce.totalOzInventory}::numeric - ${cartReservations.quantityOz}::numeric))::numeric(10, 2)::text`;

    return await this.db
      .select({
        group: cartGroups,
        reservation: cartReservations,
        product: {
          ...getTableColumns(produce),
          totalOzInventory: adjustedTotalOzInventory,
        },
        seller: {
          id: sellerAlias.id,
          name: sellerAlias.name,
          lat: sellerAlias.lat,
          lng: sellerAlias.lng,
        },
        buyer: {
          lat: buyerAlias.lat,
          lng: buyerAlias.lng,
        },
      })
      .from(cartGroups)
      .innerJoin(cartReservations, eq(cartGroups.id, cartReservations.groupId))
      .innerJoin(produce, eq(cartReservations.productId, produce.id))
      .innerJoin(sellerAlias, eq(cartGroups.sellerId, sellerAlias.id))
      .innerJoin(buyerAlias, eq(cartGroups.buyerId, buyerAlias.id))
      .where(eq(cartGroups.buyerId, buyerId));
  },

  /**
   * Removes an item from the cart, releasing the reservation early.
   *
   * @param buyerId - The ID of the user who owns the reservation
   * @param reservationId - The unique ID of the reservation to be removed
   * @returns A boolean indicating if a reservation was successfully removed
   */
  async removeFromCart(buyerId: string, reservationId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(cartReservations)
      .where(and(eq(cartReservations.id, reservationId), eq(cartReservations.buyerId, buyerId)))
      .returning({ id: cartReservations.id });

    return deleted.length > 0;
  },

  /**
   * Globally drops all expired reservations across all buyers.
   * Also cleans up any cart groups that become empty as a result.
   * Triggered automatically by the cron job.
   * @returns The number of deleted reservations
   */
  async releaseExpiredCarts(): Promise<number> {
    const now = new Date();

    return await this.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(cartReservations)
        .where(lt(cartReservations.expiresAt, now))
        .returning({ id: cartReservations.id, groupId: cartReservations.groupId });

      if (deleted.length === 0) return 0;

      const affectedGroupIds = [...new Set(deleted.map((d) => d.groupId))];

      for (const groupId of affectedGroupIds) {
        const remainingItems = await tx
          .select()
          .from(cartReservations)
          .where(eq(cartReservations.groupId, groupId))
          .limit(1);

        if (remainingItems.length === 0) {
          await tx.delete(cartGroups).where(eq(cartGroups.id, groupId));
        }
      }

      return deleted.length;
    });
  },

  /**
   * Updates an existing cart reservation's quantity or subscription status.
   * If the subscription status changes, the item is automatically moved to the
   * appropriate Cart Group (created if necessary).
   * Also resets the 15-minute expiration timer.
   *
   * @param buyerId - The ID of the user who owns the reservation
   * @param reservationId - The unique ID of the reservation
   * @param data - The update payload
   * @returns The updated cart reservation
   */
  async updateCartItem(buyerId: string, reservationId: string, data: UpdateCartPayload) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);

    return await this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({
          reservation: cartReservations,
          group: cartGroups,
          product: produce,
        })
        .from(cartReservations)
        .innerJoin(cartGroups, eq(cartReservations.groupId, cartGroups.id))
        .innerJoin(produce, eq(cartReservations.productId, produce.id))
        .where(and(eq(cartReservations.id, reservationId), eq(cartReservations.buyerId, buyerId)));

      if (!existing) {
        throw new NotFoundError(`Reservation with ID ${reservationId} not found`);
      }

      const [lockedProduct] = await tx
        .select()
        .from(produce)
        .where(eq(produce.id, existing.reservation.productId))
        .for('update');

      const productRecord = lockedProduct ?? existing.product;
      const totalInventoryOz = Number(productRecord.totalOzInventory);
      const nextQuantityOz =
        data.quantityOz !== undefined ? data.quantityOz : Number(existing.reservation.quantityOz);

      const reservedByOthersOz = await this.getReservedQuantityOz(existing.reservation.productId, {
        excludeReservationId: reservationId,
        now,
        db: tx,
      });
      const availableForItemOz = Math.max(0, totalInventoryOz - reservedByOthersOz);

      if (nextQuantityOz > availableForItemOz) {
        throw new BadRequestError(
          `Requested quantity (${nextQuantityOz} oz) exceeds available inventory (${availableForItemOz} oz)`,
        );
      }

      let targetGroupId = existing.group.id;

      if (
        data.isSubscription !== undefined &&
        data.isSubscription !== existing.group.isSubscription
      ) {
        const newFrequency = data.isSubscription ? productRecord.harvestFrequencyDays : 0;

        let [newGroup] = await tx
          .select()
          .from(cartGroups)
          .where(
            and(
              eq(cartGroups.buyerId, buyerId),
              eq(cartGroups.sellerId, existing.group.sellerId),
              eq(cartGroups.isSubscription, data.isSubscription),
              eq(cartGroups.frequencyDays, newFrequency),
            ),
          );

        if (!newGroup) {
          [newGroup] = await tx
            .insert(cartGroups)
            .values({
              buyerId,
              sellerId: existing.group.sellerId,
              isSubscription: data.isSubscription,
              frequencyDays: newFrequency,
              fulfillmentType: existing.group.fulfillmentType,
            })
            .returning();
        }

        targetGroupId = newGroup.id;
      }

      const updateData: Partial<typeof cartReservations.$inferInsert> = {
        groupId: targetGroupId,
        expiresAt,
      };

      if (data.quantityOz !== undefined) {
        updateData.quantityOz = data.quantityOz.toString();
      }

      const [updated] = await tx
        .update(cartReservations)
        .set(updateData)
        .where(and(eq(cartReservations.id, reservationId), eq(cartReservations.buyerId, buyerId)))
        .returning();

      return updated;
    });
  },

  /**
   * Updates the fulfillment type for all cart reservations belonging to a specific seller (group).
   * @param buyerId - The buyer ID
   * @param groupId - The checkout group ID
   * @param fulfillmentType - The new fulfillment type
   */
  async updateGroupFulfillment(buyerId: string, groupId: string, fulfillmentType: string) {
    await this.db
      .update(cartGroups)
      .set({ fulfillmentType })
      .where(and(eq(cartGroups.id, groupId), eq(cartGroups.buyerId, buyerId)));
  },

  /**
   * Gets a cart checkout group for a buyer.
   * @param buyerId - The buyer that owns the group
   * @param groupId - The checkout group ID
   * @returns The cart checkout group
   */
  async getCheckoutGroup(buyerId: string, groupId: string) {
    const activeCart = await this.getActiveCart(buyerId);
    return activeCart.filter((row) => row.group.id === groupId);
  },

  /**
   * Returns the total active reserved quantity (in oz) for a produce listing.
   * Optionally excludes a specific reservation ID (useful when updating an existing item).
   * @param productId - The product Id
   * @param options - Optional params
   * @param options.excludeReservationId - Reservation to exclude from quantity calculation
   * @param options.now - Current time override
   * @param options.db - Db override for transactions
   * @returns The reserved quantity
   */
  async getReservedQuantityOz(
    productId: string,
    options?: {
      excludeReservationId?: string;
      now?: Date;
      db?: DbClient;
    },
  ): Promise<number> {
    const executor = options?.db ?? this.db;
    const now = options?.now ?? new Date();

    const conditions = [
      eq(cartReservations.productId, productId),
      gt(cartReservations.expiresAt, now),
    ];

    if (options?.excludeReservationId) {
      conditions.push(ne(cartReservations.id, options.excludeReservationId));
    }

    const [row] = await executor
      .select({
        totalReserved: sql<string>`coalesce(sum(${cartReservations.quantityOz}), 0)::text`,
      })
      .from(cartReservations)
      .where(and(...conditions));

    return Number(row?.totalReserved ?? 0);
  },
};
