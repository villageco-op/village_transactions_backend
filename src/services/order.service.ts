import { HTTPException } from 'hono/http-exception';

import type { BuyerReport, OrderStatus, SellerReport } from '../db/types.js';
import { noopLogger, type AppLogger } from '../interfaces/logger.interface.js';
import { orderRepository } from '../repositories/order.repository.js';
import { reviewRepository } from '../repositories/review.repository.js';
import { userRepository } from '../repositories/user.repository.js';

import { sendPushNotification } from './notification.service.js';
import { refundCheckoutSession } from './stripe.service.js';

/**
 * Cancels a one-time order, restocks inventory, refunds the payment, and sends a notification.
 * @param orderId - The ID of the order to cancel
 * @param reason - The reason for cancellation provided by the user
 * @param requestingUserId - The ID of the user requesting the cancellation
 * @param log - App logger that defaults to a blank logger
 */
export async function cancelOrder(
  orderId: string,
  reason: string,
  requestingUserId: string,
  log: AppLogger = noopLogger,
) {
  const order = await orderRepository.getOrderById(orderId);

  if (!order) {
    throw new HTTPException(404, { message: 'Order not found' });
  }

  const isBuyer = order.buyerId === requestingUserId;
  const isSeller = order.sellerId === requestingUserId;

  if (!isBuyer && !isSeller) {
    log.warn(
      { buyerId: order.buyerId, sellerId: order.sellerId },
      'Unauthorized attempt to cancel order',
    );
    throw new HTTPException(404, { message: 'Unauthorized' });
  }

  if (order.status === 'canceled') {
    log.info('Order is already canceled, skipping further actions');
    return;
  }

  await orderRepository.updateOrderToCanceled(orderId, reason);
  log.info('Successfully updated order status to canceled in DB');

  if (order.stripeSessionId) {
    log.info({ stripeSessionId: order.stripeSessionId }, 'Initiating Stripe refund');
    await refundCheckoutSession(order.stripeSessionId);
    log.info('Stripe refund successful');
  } else {
    log.info('No Stripe Session ID found, skipping refund');
  }

  const targetUserId = order.buyerId === requestingUserId ? order.sellerId : order.buyerId;
  const role = order.buyerId === requestingUserId ? 'Buyer' : 'Seller';

  log.info({ targetUserId, role }, 'Sending cancellation push notification');

  await sendPushNotification(
    targetUserId,
    'Order Canceled ❌',
    `The ${role.toLowerCase()} has canceled the order. Reason: ${reason}`,
  );
}

/**
 * Finds all pending orders containing a specific product and cancels them.
 * Used when a seller deletes a product or marks it unavailable before fulfilling orders.
 * @param productId - The ID of the affected product
 * @param reason - The cancellation reason
 * @param requestingUserId - The seller's ID initiating the cancellation
 * @param log - App logger that defaults to a blank logger
 */
export async function batchCancelPendingOrders(
  productId: string,
  reason: string,
  requestingUserId: string,
  log: AppLogger = noopLogger,
) {
  log.info({ productId, requestingUserId }, 'Starting batch cancellation for product');

  const pendingOrderIds = await orderRepository.getPendingOrdersByProductId(productId);
  log.info({ productId, count: pendingOrderIds.length }, 'Found pending orders to cancel');

  const results = await Promise.allSettled(
    pendingOrderIds.map((orderId) => cancelOrder(orderId, reason, requestingUserId)),
  );

  // Check for any stragglers that didn't cancel correctly
  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    log.error(
      { productId, failureCount: failures.length, total: pendingOrderIds.length },
      'Batch cancellation completed with partial failures',
    );
  } else {
    log.info(
      { productId, count: pendingOrderIds.length },
      'Batch cancellation completed successfully',
    );
  }
}

/**
 * Finds all pending orders placed by a specific user and cancels them.
 * Used during account deletion to ensure unfulfilled orders aren't processed.
 * @param buyerId - The ID of the user who placed the orders
 * @param reason - The cancellation reason string
 * @param log - App logger
 */
export async function batchCancelAllPendingOrdersPlacedByUser(
  buyerId: string,
  reason: string,
  log: AppLogger = noopLogger,
) {
  log.info({ buyerId }, 'Starting batch cancellation for orders placed by user');

  const pendingOrderIds = await orderRepository.getPendingOrdersByBuyerId(buyerId);
  log.info({ buyerId, count: pendingOrderIds.length }, 'Found pending orders to cancel');

  if (pendingOrderIds.length === 0) return;

  // Execute cancellations concurrently
  const results = await Promise.allSettled(
    pendingOrderIds.map((orderId) => cancelOrder(orderId, reason, buyerId)),
  );

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    log.error(
      { buyerId, failureCount: failures.length, total: pendingOrderIds.length },
      'Batch buyer order cancellation completed with partial failures',
    );
  } else {
    log.info(
      { buyerId, count: pendingOrderIds.length },
      'All user-placed pending orders successfully canceled',
    );
  }
}

/**
 * Reschedules an order to a new time and sends a notification to the other party.
 * @param orderId - The ID of the order to reschedule
 * @param newTime - The new scheduled time string (ISO 8601)
 * @param requestingUserId - The ID of the user requesting the change
 * @param log - App logger that defaults to a blank logger
 */
export async function rescheduleOrder(
  orderId: string,
  newTime: string,
  requestingUserId: string,
  log: AppLogger = noopLogger,
) {
  const order = await orderRepository.getOrderById(orderId);

  if (!order) {
    throw new HTTPException(404, { message: 'Order not found' });
  }

  const isBuyer = order.buyerId === requestingUserId;
  const isSeller = order.sellerId === requestingUserId;

  if (!isBuyer && !isSeller) {
    log.warn('Unauthorized attempt to reschedule order');
    throw new HTTPException(404, { message: 'Unauthorized' });
  }

  if (order.status !== 'pending' && order.status !== 'paid') {
    log.warn({ status: order.status }, 'Attempted to reschedule non-pending order');
    throw new HTTPException(400, { message: 'Only pending orders can be rescheduled' });
  }

  const newScheduledTime = new Date(newTime);
  await orderRepository.updateOrderScheduleTime(orderId, newScheduledTime);
  log.info({ newTime: newScheduledTime.toISOString() }, 'Successfully updated order schedule time');

  const targetUserId = isBuyer ? order.sellerId : order.buyerId;
  const role = isBuyer ? 'Buyer' : 'Seller';

  const dateString = newScheduledTime.toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  log.info({ targetUserId }, 'Sending reschedule push notification');
  await sendPushNotification(
    targetUserId,
    'Order Rescheduled 🕒',
    `The ${role.toLowerCase()} has requested a new time for your order: ${dateString}.`,
  );
}

/**
 * Gets historical or active orders for a user with pagination.
 * @param userId - The ID of the user requesting their orders
 * @param role - Whether the user is acting as a 'buyer' or 'seller'
 * @param statuses - Optional statuses to filter by
 * @param timeframe - Optional timeframe string (e.g. "30days")
 * @param productId - Optionaly get only reviews connected to a product
 * @param page - Current page number
 * @param limit - Number of records per page
 * @param offset - Offset index for database query
 * @param log - App logger that defaults to a blank logger
 * @returns Paginated list of orders
 */
export async function getOrders(
  userId: string,
  role: 'buyer' | 'seller',
  statuses: OrderStatus[] | undefined,
  timeframe: string | undefined,
  productId: string | undefined,
  page: number,
  limit: number,
  offset: number,
  log: AppLogger = noopLogger,
) {
  let timeframeDays: number | undefined;

  if (timeframe) {
    const match = timeframe.match(/^(\d+)days$/);
    if (match) {
      timeframeDays = parseInt(match[1], 10);
    }
  }

  const { items, total } = await orderRepository.getOrders({
    userId,
    role,
    statuses,
    timeframeDays,
    productId,
    limit,
    offset,
  });

  log.info({ count: items.length, total }, 'Successfully retrieved orders');

  return {
    data: items,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / (limit || 1)),
    },
  };
}

/**
 * Gets formatted payout line items for the seller based on a specific rolling timeframe with pagination.
 * @param sellerId - User's (Seller's) unique ID
 * @param timeframe - e.g. "90days"
 * @param page - Current page number
 * @param limit - Number of records per page
 * @param offset - Offset index for database query
 * @param log - App logger that defaults to a blank logger
 * @returns Standardized paginated response of payout records
 */
export async function getSellerPayouts(
  sellerId: string,
  timeframe: string,
  page: number,
  limit: number,
  offset: number,
  log: AppLogger = noopLogger,
) {
  const daysMatch = timeframe.match(/^(\d+)days$/);
  const days = daysMatch ? parseInt(daysMatch[1], 10) : 90;

  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);

  const { items, total } = await orderRepository.getPayoutHistory(
    sellerId,
    startDate,
    limit,
    offset,
  );

  const data = items.map((row) => {
    const qtyOz = Number(row.quantityOz);
    const price = Number(row.pricePerOz);

    return {
      date: row.date?.toISOString() ?? new Date().toISOString(),
      buyerName: row.buyerName ?? 'Unknown',
      productName: row.productName ?? 'Unknown',
      quantityLbs: Number((qtyOz / 16).toFixed(2)),
      amountDollars: Number((qtyOz * price).toFixed(2)),
    };
  });

  log.info({ count: data.length, total }, 'Successfully generated payout report');

  return {
    data,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / (limit || 1)),
    },
  };
}

/**
 * Retrieves comprehensive details of a specific order.
 * Ensures the requesting user is either the buyer or the seller.
 * @param orderId - The ID of the order
 * @param requestingUserId - The ID of the authenticated user
 * @param log - App logger that defaults to a blank logger
 * @returns Full order data with order items and buyer and seller info
 */
export async function getOrderDetails(
  orderId: string,
  requestingUserId: string,
  log: AppLogger = noopLogger,
) {
  const orderData = await orderRepository.getOrderWithItemsById(orderId);

  if (!orderData) {
    log.info('Order details request failed: Order not found');
    throw new HTTPException(404, { message: 'Order not found' });
  }

  const isBuyer = orderData.buyerId === requestingUserId;
  const isSeller = orderData.sellerId === requestingUserId;

  if (!isBuyer && !isSeller) {
    log.warn('Unauthorized access attempt to order details');
    throw new HTTPException(404, { message: 'Order not found' });
  }

  const [buyerData, sellerData, reviewData] = await Promise.all([
    userRepository.findById(orderData.buyerId),
    userRepository.findById(orderData.sellerId),
    reviewRepository.findByOrderAndBuyer(orderId, orderData.buyerId),
  ]);

  log.info('Successfully compiled order, buyer, seller, and review data');

  const safeBuyer = buyerData
    ? {
        id: buyerData.id,
        name: buyerData.name,
        email: buyerData.email,
        location: {
          lat: buyerData.lat ?? null,
          lng: buyerData.lng ?? null,
          address: buyerData.address ?? null,
          city: buyerData.city ?? null,
          state: buyerData.state ?? null,
          country: buyerData.country ?? null,
          zip: buyerData.zip ?? null,
        },
      }
    : null;

  const safeSeller = sellerData
    ? {
        id: sellerData.id,
        name: sellerData.name,
        email: sellerData.email,
        location: {
          lat: sellerData.lat ?? null,
          lng: sellerData.lng ?? null,
          address: sellerData.address ?? null,
          city: sellerData.city ?? null,
          state: sellerData.state ?? null,
          country: sellerData.country ?? null,
          zip: sellerData.zip ?? null,
        },
      }
    : null;

  const { stripeSessionId: _stripeSessionId, ...safeOrderData } = orderData;

  return {
    ...safeOrderData,
    buyer: safeBuyer,
    seller: safeSeller,
    review: reviewData ?? null,
  };
}

/**
 * Report a new status for an order as the buyer or seller.
 * @param orderId - The order Id
 * @param userId - The user Id
 * @param reportData - The reported status
 * @param reportData.report - The status
 * @returns - The updated order
 */
export async function reportOrderStatus(
  orderId: string,
  userId: string,
  reportData: { report: BuyerReport | SellerReport },
) {
  const order = await orderRepository.getOrderById(orderId);
  if (!order) {
    throw new HTTPException(404, { message: 'Order not found' });
  }

  const now = new Date();
  const scheduledTime = new Date(order.scheduledTime);
  const hoursSinceScheduled = (now.getTime() - scheduledTime.getTime()) / (1000 * 60 * 60);

  const isBuyer = order.buyerId === userId;
  const isSeller = order.sellerId === userId;

  if (!isBuyer && !isSeller) {
    throw new HTTPException(403, { message: 'Forbidden' });
  }

  if (isBuyer) {
    if (hoursSinceScheduled < 0) {
      throw new HTTPException(400, { message: 'Cannot report status before scheduled time' });
    }

    if (hoursSinceScheduled > 24 && !order.buyerReport) {
      throw new HTTPException(400, { message: 'Buyer reporting window (24 hours) has passed' });
    }

    if (reportData.report === 'received') {
      return await orderRepository.updateBuyerReport(orderId, 'received', 'completed');
    } else {
      return await orderRepository.updateBuyerReport(orderId, 'not_received');
    }
  } else {
    if (hoursSinceScheduled <= 24 && !order.buyerReport) {
      throw new HTTPException(400, {
        message: 'Must wait for buyer reporting window (24h) to pass before seller reporting',
      });
    }

    return await orderRepository.updateSellerReport(orderId, 'fulfilled', 'completed');
  }
}

/**
 * Dispute an order as the buyer or seller.
 * @param orderId - The order Id
 * @param userId - The user Id
 * @returns The updated order
 */
export async function disputeOrder(orderId: string, userId: string) {
  const order = await orderRepository.getOrderById(orderId);
  if (!order) {
    throw new HTTPException(404, { message: 'Order not found' });
  }

  const now = new Date();
  const statusUpdatedAt = order.statusUpdatedAt
    ? new Date(order.statusUpdatedAt)
    : new Date(order.updatedAt!);
  const hoursSinceStatusUpdate = (now.getTime() - statusUpdatedAt.getTime()) / (1000 * 60 * 60);

  if (hoursSinceStatusUpdate > 48) {
    throw new HTTPException(400, { message: 'Dispute window has closed (48 hours exceeded)' });
  }

  const isBuyer = order.buyerId === userId;
  const isSeller = order.sellerId === userId;

  if (!isBuyer && !isSeller) {
    throw new HTTPException(403, { message: 'Forbidden' });
  }

  if (isBuyer) {
    if (!order.sellerReport && order.status !== 'completed') {
      throw new HTTPException(400, {
        message: 'Buyer can only dispute if seller reported or order was auto completed',
      });
    }
  } else {
    if (!order.buyerReport) {
      throw new HTTPException(400, { message: 'Seller can only dispute if buyer reported' });
    }
  }

  return await orderRepository.disputeOrder(orderId);
}

/**
 * Autocompletes all passed orders.
 * @returns The updated orders
 */
export async function autoCompletePassedOrders() {
  return await orderRepository.autoCompletePassedOrders();
}
