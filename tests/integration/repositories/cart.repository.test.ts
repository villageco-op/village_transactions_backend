import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  truncateTables,
  getTestDb,
  closeTestDbConnection,
} from '../../test-utils/testcontainer-db.js';
import { cartRepository } from '../../../src/repositories/cart.repository.js';
import { users, produce, cartReservations, cartGroups } from '../../../src/db/schema.js';
import { BadRequestError, NotFoundError } from '../../../src/lib/errors.js';
import type { CartReservation, DbClient } from '../../../src/db/types.js';

describe('CartRepository - Integration', { timeout: 60_000 }, () => {
  let testDb: any;
  const BUYER_ID = 'buyer_repo_123';
  const SELLER_ID = 'seller_repo_123';
  let productId: string;
  let secondProductId: string;

  beforeAll(() => {
    testDb = getTestDb();
    cartRepository.setDb(testDb);
  });

  afterAll(async () => {
    await closeTestDbConnection();
  });

  beforeEach(async () => {
    await truncateTables(testDb);

    await testDb.insert(users).values([
      { id: BUYER_ID, email: 'buyer@test.com', name: 'Test Buyer', lat: 40.7128, lng: -74.006 },
      { id: SELLER_ID, email: 'seller@test.com', name: 'Test Seller', lat: 40.7306, lng: -73.9352 },
    ]);

    const insertedProduce = await testDb
      .insert(produce)
      .values([
        {
          sellerId: SELLER_ID,
          title: 'Test Kale',
          pricePerOz: '0.50',
          totalOzInventory: '100',
          harvestFrequencyDays: 7,
          status: 'active',
          seasonStart: '2024-01-01',
          seasonEnd: '2024-12-31',
        },
        {
          sellerId: SELLER_ID,
          title: 'Test Carrots',
          pricePerOz: '0.35',
          totalOzInventory: '200',
          harvestFrequencyDays: 14,
          status: 'active',
          seasonStart: '2024-01-01',
          seasonEnd: '2024-12-31',
        },
      ])
      .returning();

    productId = insertedProduce[0].id;
    secondProductId = insertedProduce[1].id;
  });

  describe('addToCart', () => {
    it('should create a cart group and a reservation simultaneously', async () => {
      const payload = { productId, quantityOz: 10, isSubscription: false };

      const reservation = await cartRepository.addToCart(BUYER_ID, payload);

      // Verify Reservation
      expect(reservation.groupId).toBeDefined();
      expect(reservation.productId).toBe(productId);
      expect(reservation.quantityOz).toBe('10.00');

      // Verify Group was created automatically
      const [group] = await testDb
        .select()
        .from(cartGroups)
        .where(eq(cartGroups.id, reservation.groupId));
      expect(group.buyerId).toBe(BUYER_ID);
      expect(group.sellerId).toBe(SELLER_ID);
      expect(group.isSubscription).toBe(false);
      expect(group.frequencyDays).toBe(0);
      expect(group.fulfillmentType).toBe('pickup');
    });

    it('should reuse an existing group and add to existing reservation quantity for the same product', async () => {
      const res1 = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 5,
        isSubscription: false,
      });
      const res2 = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 7.5,
        isSubscription: false,
      });

      expect(res1.id).toBe(res2.id);
      expect(res1.groupId).toBe(res2.groupId);
      expect(res2.quantityOz).toBe('12.50');
      expect(new Date(res2.expiresAt).getTime()).toBeGreaterThanOrEqual(
        new Date(res1.expiresAt).getTime(),
      );

      const groups = await testDb.select().from(cartGroups).where(eq(cartGroups.buyerId, BUYER_ID));
      expect(groups).toHaveLength(1);

      const reservations = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.groupId, res1.groupId));
      expect(reservations).toHaveLength(1);
      expect(reservations[0].quantityOz).toBe('12.50');
    });

    it('should create a separate reservation within the same group for a different product', async () => {
      const res1 = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 8,
        isSubscription: false,
      });
      const res2 = await cartRepository.addToCart(BUYER_ID, {
        productId: secondProductId,
        quantityOz: 12,
        isSubscription: false,
      });

      expect(res2.groupId).toBe(res1.groupId);
      expect(res2.id).not.toBe(res1.id);

      const reservations = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.groupId, res1.groupId));
      expect(reservations).toHaveLength(2);
    });

    it('should create a separate cart group when subscription status differs', async () => {
      const oneTimeRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 6,
        isSubscription: false,
      });
      const subRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 6,
        isSubscription: true,
      });

      expect(subRes.groupId).not.toBe(oneTimeRes.groupId);
      expect(subRes.id).not.toBe(oneTimeRes.id);

      const groups = await testDb.select().from(cartGroups).where(eq(cartGroups.buyerId, BUYER_ID));
      expect(groups).toHaveLength(2);
    });

    it('should replace an expired reservation instead of adding to stale quantity', async () => {
      const initial = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 15,
        isSubscription: false,
      });

      const pastDate = new Date(Date.now() - 60 * 1000);
      await testDb
        .update(cartReservations)
        .set({ expiresAt: pastDate })
        .where(eq(cartReservations.id, initial.id));

      const refreshed = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 4,
        isSubscription: false,
      });

      expect(refreshed.groupId).toBe(initial.groupId);
      expect(refreshed.id).not.toBe(initial.id);
      expect(refreshed.quantityOz).toBe('4.00');
      expect(new Date(refreshed.expiresAt).getTime()).toBeGreaterThan(Date.now());

      const reservations = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.groupId, initial.groupId));
      expect(reservations).toHaveLength(1);
      expect(reservations[0].id).toBe(refreshed.id);
      expect(reservations[0].quantityOz).toBe('4.00');
    });

    it('should throw NotFoundError when product does not exist', async () => {
      const missingProductId = '00000000-0000-0000-0000-000000000000';

      await expect(
        cartRepository.addToCart(BUYER_ID, {
          productId: missingProductId,
          quantityOz: 5,
          isSubscription: false,
        }),
      ).rejects.toThrow(NotFoundError);
    });

    it('should throw BadRequestError when requested quantity exceeds total inventory', async () => {
      await expect(
        cartRepository.addToCart(BUYER_ID, {
          productId,
          quantityOz: 100.01,
          isSubscription: false,
        }),
      ).rejects.toThrow(BadRequestError);

      const reservations = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.productId, productId));
      expect(reservations).toHaveLength(0);
    });

    it('should allow adding up to exact remaining available inventory', async () => {
      await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 60,
        isSubscription: false,
      });

      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      const reservation = await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 40,
        isSubscription: false,
      });

      expect(reservation.quantityOz).toBe('40.00');
    });

    it('should throw BadRequestError when requested quantity exceeds remaining inventory after active reservations', async () => {
      await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 75,
        isSubscription: false,
      });

      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      await expect(
        cartRepository.addToCart(secondBuyerId, {
          productId,
          quantityOz: 30,
          isSubscription: false,
        }),
      ).rejects.toThrow('Requested quantity (30 oz) exceeds available inventory (25 oz)');
    });

    it('should free up inventory from expired reservations before checking availability', async () => {
      const initial = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 100,
        isSubscription: false,
      });

      const pastDate = new Date(Date.now() - 60 * 1000);
      await testDb
        .update(cartReservations)
        .set({ expiresAt: pastDate })
        .where(eq(cartReservations.id, initial.id));

      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      const reservation = await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 80,
        isSubscription: false,
      });

      expect(reservation.quantityOz).toBe('80.00');
    });

    it('should throw BadRequestError with 0 oz available when inventory is over-reserved', async () => {
      await testDb.update(produce).set({ totalOzInventory: '50' }).where(eq(produce.id, productId));

      const now = new Date();
      const futureDate = new Date(now.getTime() + 10 * 60 * 1000);
      const [group] = await testDb
        .insert(cartGroups)
        .values({
          buyerId: BUYER_ID,
          sellerId: SELLER_ID,
          isSubscription: false,
          frequencyDays: 0,
          fulfillmentType: 'pickup',
        })
        .returning();

      await testDb.insert(cartReservations).values({
        groupId: group.id,
        buyerId: BUYER_ID,
        productId,
        quantityOz: '75',
        expiresAt: futureDate,
      });

      await expect(
        cartRepository.addToCart(BUYER_ID, {
          productId,
          quantityOz: 1,
          isSubscription: false,
        }),
      ).rejects.toThrow('Requested quantity (1 oz) exceeds available inventory (0 oz)');
    });

    it('should reject excess concurrent calls when combined requested quantity exceeds inventory', async () => {
      const buyers = ['buyer_conc_1', 'buyer_conc_2', 'buyer_conc_3'];
      await testDb.insert(users).values(
        buyers.map((id, index) => ({
          id,
          email: `conc${index + 1}@test.com`,
          name: `Concurrent Buyer ${index + 1}`,
          lat: 40.7128,
          lng: -74.006,
        })),
      );

      // Total inventory is 100 oz; three concurrent 60 oz requests total 180 oz
      const results = await Promise.allSettled(
        buyers.map((buyerId) =>
          cartRepository.addToCart(buyerId, {
            productId,
            quantityOz: 60,
            isSubscription: false,
          }),
        ),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(2);
      for (const item of rejected) {
        expect(item.reason).toBeInstanceOf(BadRequestError);
      }

      const reservations = (await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.productId, productId))) as CartReservation[];
      const reservedSum = reservations.reduce((sum, r) => sum + Number(r.quantityOz), 0);

      expect(reservations).toHaveLength(1);
      expect(reservedSum).toBe(60);
    });
  });

  describe('getActiveCart', () => {
    it('should cleanup expired reservations AND orphaned groups', async () => {
      // Manually insert an expired reservation and its group
      const [group] = await testDb
        .insert(cartGroups)
        .values({
          buyerId: BUYER_ID,
          sellerId: SELLER_ID,
        })
        .returning();

      await testDb.insert(cartReservations).values({
        groupId: group.id,
        buyerId: BUYER_ID,
        productId,
        quantityOz: '10',
        expiresAt: new Date(Date.now() - 1000), // Expired
      });

      // Insert an active reservation
      await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 5,
        isSubscription: true,
      });

      const activeCart = await cartRepository.getActiveCart(BUYER_ID);

      // Should only have the active one
      expect(activeCart).toHaveLength(1);
      expect(activeCart[0].group.isSubscription).toBe(true);

      // Verify DB cleanup
      const dbGroups = await testDb
        .select()
        .from(cartGroups)
        .where(eq(cartGroups.buyerId, BUYER_ID));
      const dbRes = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.buyerId, BUYER_ID));

      expect(dbGroups).toHaveLength(1); // Orphaned group should be deleted
      expect(dbRes).toHaveLength(1);
    });

    it('should reduce product totalOzInventory by the cart reservation amount', async () => {
      await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 25.5,
        isSubscription: false,
      });

      const activeCart = await cartRepository.getActiveCart(BUYER_ID);

      expect(activeCart).toHaveLength(1);
      expect(activeCart[0].reservation.quantityOz).toBe('25.50');
      expect(activeCart[0].product.totalOzInventory).toBe('74.50');
    });

    it('should floor adjusted product totalOzInventory at 0.00 when reservation exceeds totalOzInventory', async () => {
      await testDb.update(produce).set({ totalOzInventory: '20' }).where(eq(produce.id, productId));

      const [group] = await testDb
        .insert(cartGroups)
        .values({
          buyerId: BUYER_ID,
          sellerId: SELLER_ID,
          isSubscription: false,
          frequencyDays: 0,
          fulfillmentType: 'pickup',
        })
        .returning();

      const futureDate = new Date(Date.now() + 10 * 60 * 1000);
      await testDb.insert(cartReservations).values({
        groupId: group.id,
        buyerId: BUYER_ID,
        productId,
        quantityOz: '35',
        expiresAt: futureDate,
      });

      const activeCart = await cartRepository.getActiveCart(BUYER_ID);

      expect(activeCart).toHaveLength(1);
      expect(activeCart[0].product.totalOzInventory).toBe('0.00');
    });

    it('should only subtract the current buyer reservation and not another buyer reservation', async () => {
      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 15,
        isSubscription: false,
      });

      // Second buyer reserves 40 oz; BUYER_ID's returned product inventory reflects 100 - 15 = 85.00
      await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 40,
        isSubscription: false,
      });

      const activeCart = await cartRepository.getActiveCart(BUYER_ID);

      expect(activeCart).toHaveLength(1);
      expect(activeCart[0].product.id).toBe(productId);
      expect(activeCart[0].product.totalOzInventory).toBe('85.00');
    });
  });

  describe('updateCartItem', () => {
    it('should move a reservation to a new group when isSubscription is toggled', async () => {
      // Start as one-time purchase
      const initial = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 10,
        isSubscription: false,
      });
      const originalGroupId = initial.groupId;

      // Update to subscription
      const updated = await cartRepository.updateCartItem(BUYER_ID, initial.id, {
        isSubscription: true,
      });

      // Should have a new group ID
      expect(updated.groupId).not.toBe(originalGroupId);

      const [newGroup] = await testDb
        .select()
        .from(cartGroups)
        .where(eq(cartGroups.id, updated.groupId));
      expect(newGroup.isSubscription).toBe(true);
      expect(newGroup.frequencyDays).toBe(7); // Pulled from product harvestFrequencyDays
    });

    it('should update quantity without changing the group', async () => {
      const initial = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 10,
        isSubscription: false,
      });

      await cartRepository.updateCartItem(BUYER_ID, initial.id, { quantityOz: 25 });

      const [updated] = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.id, initial.id));
      expect(updated.quantityOz).toBe('25.00');
      expect(updated.groupId).toBe(initial.groupId);
    });

    it('should throw BadRequestError when updated quantity exceeds total inventory', async () => {
      const initial = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 20,
        isSubscription: false,
      });

      await expect(
        cartRepository.updateCartItem(BUYER_ID, initial.id, { quantityOz: 100.01 }),
      ).rejects.toThrow(BadRequestError);

      const [unchanged] = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.id, initial.id));
      expect(unchanged.quantityOz).toBe('20.00');
    });

    it('should allow increasing quantity up to total inventory minus other buyers reservations', async () => {
      const firstBuyerRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 30,
        isSubscription: false,
      });

      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      const secondBuyerRes = await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 25,
        isSubscription: false,
      });

      // Total is 100 oz; other buyer holds 25 oz -> max allowed for first buyer is 75 oz
      await cartRepository.updateCartItem(BUYER_ID, firstBuyerRes.id, {
        quantityOz: 75,
      });

      const [updatedFirst] = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.id, firstBuyerRes.id));
      expect(updatedFirst.quantityOz).toBe('75.00');

      const [unchangedSecond] = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.id, secondBuyerRes.id));
      expect(unchangedSecond.quantityOz).toBe('25.00');
    });

    it('should throw BadRequestError when requested quantity exceeds inventory available after other reservations', async () => {
      const firstBuyerRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 20,
        isSubscription: false,
      });

      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 70,
        isSubscription: false,
      });

      // 100 - 70 reserved by others = 30 oz available
      await expect(
        cartRepository.updateCartItem(BUYER_ID, firstBuyerRes.id, {
          quantityOz: 35,
        }),
      ).rejects.toThrow('Requested quantity (35 oz) exceeds available inventory (30 oz)');
    });

    it('should ignore expired reservations held by other buyers when computing available inventory', async () => {
      const firstBuyerRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 20,
        isSubscription: false,
      });

      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      const secondBuyerRes = await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 80,
        isSubscription: false,
      });

      const pastDate = new Date(Date.now() - 60 * 1000);
      await testDb
        .update(cartReservations)
        .set({ expiresAt: pastDate })
        .where(eq(cartReservations.id, secondBuyerRes.id));

      await cartRepository.updateCartItem(BUYER_ID, firstBuyerRes.id, {
        quantityOz: 90,
      });

      const [updatedFirst] = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.id, firstBuyerRes.id));
      expect(updatedFirst.quantityOz).toBe('90.00');
    });

    it('should re-check availability when toggling isSubscription if existing quantity exceeds remaining inventory', async () => {
      const subRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 50,
        isSubscription: false,
      });

      // Lower product inventory to 40 oz after initial reservation
      await testDb.update(produce).set({ totalOzInventory: '40' }).where(eq(produce.id, productId));

      await expect(
        cartRepository.updateCartItem(BUYER_ID, subRes.id, {
          isSubscription: true,
        }),
      ).rejects.toThrow('Requested quantity (50 oz) exceeds available inventory (40 oz)');
    });

    it('should allow concurrent updateCartItem calls when combined quantities stay within inventory', async () => {
      const firstRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 20,
        isSubscription: false,
      });

      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      const secondRes = await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 20,
        isSubscription: false,
      });

      await Promise.all([
        cartRepository.updateCartItem(BUYER_ID, firstRes.id, { quantityOz: 50 }),
        cartRepository.updateCartItem(secondBuyerId, secondRes.id, { quantityOz: 50 }),
      ]);

      const reservations = (await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.productId, productId))) as CartReservation[];
      const reservedSum = reservations.reduce((sum, r) => sum + Number(r.quantityOz), 0);

      expect(reservedSum).toBe(100);
    });

    it('should reject excess concurrent updateCartItem calls when combined quantities exceed inventory', async () => {
      const buyers = ['buyer_upd_1', 'buyer_upd_2', 'buyer_upd_3'];
      await testDb.insert(users).values(
        buyers.map((id, index) => ({
          id,
          email: `upd${index + 1}@test.com`,
          name: `Update Buyer ${index + 1}`,
          lat: 40.7128,
          lng: -74.006,
        })),
      );

      const initialReservations = await Promise.all(
        buyers.map((buyerId) =>
          cartRepository.addToCart(buyerId, {
            productId,
            quantityOz: 20,
            isSubscription: false,
          }),
        ),
      );

      // Total inventory is 100 oz; raising all three to 60 oz would require 180 oz total
      const results = await Promise.allSettled(
        buyers.map((buyerId, idx) =>
          cartRepository.updateCartItem(buyerId, initialReservations[idx].id, {
            quantityOz: 60,
          }),
        ),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      // With 100 oz total, 2 buyers can reach 60 oz + 20 oz = 80 oz, or 1 buyer reaches 60 oz + two stay at 20 oz = 100 oz;
      // the third raising to 60 oz (60 + 60 + 20 = 140 oz > 100 oz) must fail with BadRequestError
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      expect(rejected.length).toBeGreaterThanOrEqual(1);
      for (const item of rejected) {
        expect((item as PromiseRejectedResult).reason).toBeInstanceOf(BadRequestError);
      }

      const reservations = (await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.productId, productId))) as CartReservation[];
      const reservedSum = reservations.reduce((sum, r) => sum + Number(r.quantityOz), 0);
      expect(reservedSum).toBeLessThanOrEqual(100);
    });
  });

  describe('updateGroupFulfillment', () => {
    it('should update fulfillmentType for the entire group', async () => {
      const res = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 10,
        isSubscription: false,
      });

      await cartRepository.updateGroupFulfillment(BUYER_ID, res.groupId, 'delivery');

      const [group] = await testDb.select().from(cartGroups).where(eq(cartGroups.id, res.groupId));
      expect(group.fulfillmentType).toBe('delivery');
    });
  });

  describe('removeFromCart', () => {
    it('should remove the reservation record', async () => {
      const res = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 10,
        isSubscription: false,
      });

      const success = await cartRepository.removeFromCart(BUYER_ID, res.id);
      expect(success).toBe(true);

      const check = await testDb
        .select()
        .from(cartReservations)
        .where(eq(cartReservations.id, res.id));
      expect(check).toHaveLength(0);
    });
  });

  describe('releaseExpiredCarts', () => {
    it('should globally clear expired items regardless of buyer', async () => {
      const BUYER_2 = 'buyer_2';
      await testDb.insert(users).values({ id: BUYER_2, email: 'b2@test.com' });

      // Create expired items for two different buyers
      const g1 = await testDb
        .insert(cartGroups)
        .values({ buyerId: BUYER_ID, sellerId: SELLER_ID })
        .returning();
      const g2 = await testDb
        .insert(cartGroups)
        .values({ buyerId: BUYER_2, sellerId: SELLER_ID })
        .returning();

      await testDb.insert(cartReservations).values([
        {
          groupId: g1[0].id,
          buyerId: BUYER_ID,
          productId,
          quantityOz: '1',
          expiresAt: new Date(Date.now() - 1000),
        },
        {
          groupId: g2[0].id,
          buyerId: BUYER_2,
          productId,
          quantityOz: '1',
          expiresAt: new Date(Date.now() - 1000),
        },
      ]);

      const count = await cartRepository.releaseExpiredCarts();
      expect(count).toBe(2);

      const remaining = await testDb.select().from(cartReservations);
      expect(remaining).toHaveLength(0);
    });
  });

  describe('getReservedQuantityOz', () => {
    it('should return 0 when there are no reservations for the product', async () => {
      const reserved = await cartRepository.getReservedQuantityOz(productId);
      expect(reserved).toBe(0);
    });

    it('should sum active reservations across multiple buyers for the target product only', async () => {
      const secondBuyerId = 'buyer_repo_456';
      await testDb.insert(users).values({
        id: secondBuyerId,
        email: 'buyer2@test.com',
        name: 'Second Buyer',
        lat: 40.7128,
        lng: -74.006,
      });

      await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 15.5,
        isSubscription: false,
      });
      await cartRepository.addToCart(secondBuyerId, {
        productId,
        quantityOz: 24.5,
        isSubscription: false,
      });
      // Different product should not be included
      await cartRepository.addToCart(BUYER_ID, {
        productId: secondProductId,
        quantityOz: 50,
        isSubscription: false,
      });

      const reserved = await cartRepository.getReservedQuantityOz(productId);
      expect(reserved).toBe(40);
    });

    it('should exclude expired reservations and respect custom now override', async () => {
      const activeRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 20,
        isSubscription: false,
      });

      const soonToExpireRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 30,
        isSubscription: true,
      });

      const expiredDate = new Date(Date.now() - 60 * 1000);
      await testDb
        .update(cartReservations)
        .set({ expiresAt: expiredDate })
        .where(eq(cartReservations.id, activeRes.id));

      // Default now excludes activeRes (expired) but includes soonToExpireRes
      const defaultReserved = await cartRepository.getReservedQuantityOz(productId);
      expect(defaultReserved).toBe(30);

      // Advancing `now` past soonToExpireRes.expiresAt excludes both
      const futureNow = new Date(new Date(soonToExpireRes.expiresAt).getTime() + 1000);
      const futureReserved = await cartRepository.getReservedQuantityOz(productId, {
        now: futureNow,
      });
      expect(futureReserved).toBe(0);
    });

    it('should exclude the specified reservationId when calculating reserved quantity', async () => {
      const firstRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 18,
        isSubscription: false,
      });
      const secondRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 22,
        isSubscription: true,
      });

      const withoutFirst = await cartRepository.getReservedQuantityOz(productId, {
        excludeReservationId: firstRes.id,
      });
      expect(withoutFirst).toBe(22);

      const withoutSecond = await cartRepository.getReservedQuantityOz(productId, {
        excludeReservationId: secondRes.id,
      });
      expect(withoutSecond).toBe(18);
    });

    it('should read uncommitted changes when passed a transaction db client', async () => {
      const initialRes = await cartRepository.addToCart(BUYER_ID, {
        productId,
        quantityOz: 30,
        isSubscription: false,
      });

      await testDb.transaction(async (tx: DbClient) => {
        await tx.delete(cartReservations).where(eq(cartReservations.id, initialRes.id));

        // Transaction client sees the uncommitted delete
        const insideTxReserved = await cartRepository.getReservedQuantityOz(productId, {
          db: tx,
        });
        expect(insideTxReserved).toBe(0);

        // Outside connection still sees committed 30 oz before commit
        const outsideTxReserved = await cartRepository.getReservedQuantityOz(productId);
        expect(outsideTxReserved).toBe(30);
      });
    });
  });
});
