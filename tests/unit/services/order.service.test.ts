import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HTTPException } from 'hono/http-exception';

import {
  cancelOrder,
  getOrderDetails,
  getOrders,
  getSellerPayouts,
  rescheduleOrder,
  batchCancelPendingOrders,
  batchCancelAllPendingOrdersPlacedByUser,
  disputeOrder,
  reportOrderStatus,
} from '../../../src/services/order.service.js';
import { orderRepository } from '../../../src/repositories/order.repository.js';
import { refundCheckoutSession } from '../../../src/services/stripe.service.js';
import { sendPushNotification } from '../../../src/services/notification.service.js';
import { userRepository } from '../../../src/repositories/user.repository.js';
import { reviewRepository } from '../../../src/repositories/review.repository.js';

vi.mock('../../../src/repositories/order.repository.js', () => ({
  orderRepository: {
    getOrderById: vi.fn(),
    updateOrderToCanceled: vi.fn(),
    updateOrderScheduleTime: vi.fn(),
    getOrders: vi.fn(),
    getPayoutHistory: vi.fn(),
    getOrderWithItemsById: vi.fn(),
    getPendingOrdersByProductId: vi.fn(),
    getPendingOrdersByBuyerId: vi.fn(),
    updateBuyerReport: vi.fn(),
    updateSellerReport: vi.fn(),
    disputeOrder: vi.fn(),
  },
}));

vi.mock('../../../src/repositories/user.repository.js', () => ({
  userRepository: {
    findById: vi.fn(),
  },
}));

vi.mock('../../../src/repositories/review.repository.js', () => ({
  reviewRepository: {
    findByOrderAndBuyer: vi.fn(),
  },
}));

vi.mock('../../../src/services/stripe.service.js', () => ({
  refundCheckoutSession: vi.fn(),
}));

vi.mock('../../../src/services/notification.service.js', () => ({
  sendPushNotification: vi.fn(),
}));

describe('OrderService - cancelOrder', () => {
  const mockOrder = {
    id: 'order_123',
    buyerId: 'buyer_1',
    sellerId: 'seller_1',
    status: 'active',
    stripeSessionId: 'cs_test_123',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should successfully cancel order, process refund, and send notification to seller if buyer cancels', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);
    vi.mocked(orderRepository.updateOrderToCanceled).mockResolvedValueOnce(mockOrder as any);

    await cancelOrder('order_123', 'Changed my mind', 'buyer_1');

    expect(orderRepository.getOrderById).toHaveBeenCalledWith('order_123');
    expect(orderRepository.updateOrderToCanceled).toHaveBeenCalledWith(
      'order_123',
      'Changed my mind',
    );
    expect(refundCheckoutSession).toHaveBeenCalledWith('cs_test_123');
    expect(sendPushNotification).toHaveBeenCalledWith(
      'seller_1',
      'Order Canceled ❌',
      'The buyer has canceled the order. Reason: Changed my mind',
    );
  });

  it('should successfully cancel order, process refund, and send notification to buyer if seller cancels', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);
    vi.mocked(orderRepository.updateOrderToCanceled).mockResolvedValueOnce(mockOrder as any);

    await cancelOrder('order_123', 'Out of stock', 'seller_1');

    expect(orderRepository.getOrderById).toHaveBeenCalledWith('order_123');
    expect(orderRepository.updateOrderToCanceled).toHaveBeenCalledWith('order_123', 'Out of stock');
    expect(refundCheckoutSession).toHaveBeenCalledWith('cs_test_123');
    expect(sendPushNotification).toHaveBeenCalledWith(
      'buyer_1',
      'Order Canceled ❌',
      'The seller has canceled the order. Reason: Out of stock',
    );
  });

  it('should return early if the order is already canceled', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce({
      ...mockOrder,
      status: 'canceled',
    } as any);

    await cancelOrder('order_123', 'Reason', 'buyer_1');

    expect(orderRepository.updateOrderToCanceled).not.toHaveBeenCalled();
    expect(refundCheckoutSession).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it('should throw an HTTPException 404 if the order does not exist', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(null as any);

    await expect(cancelOrder('invalid_id', 'Reason', 'buyer_1')).rejects.toThrow(
      new HTTPException(404, { message: 'Order not found' }),
    );

    expect(orderRepository.updateOrderToCanceled).not.toHaveBeenCalled();
  });

  it('should throw an HTTPException 404 if a user not part of the order attempts to cancel', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

    await expect(cancelOrder('order_123', 'Reason', 'random_hacker')).rejects.toThrow(
      new HTTPException(404, { message: 'Unauthorized' }),
    );

    expect(orderRepository.updateOrderToCanceled).not.toHaveBeenCalled();
  });
});

describe('OrderService - batchCancelPendingOrders', () => {
  const mockProductId = 'prod_123';
  const mockReason = 'The farmer removed an item in this order from their shop.';
  const mockSellerId = 'seller_123';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should find pending orders and trigger cancellation for each', async () => {
    const mockOrderIds = ['order_1', 'order_2', 'order_3'];
    vi.mocked(orderRepository.getPendingOrdersByProductId).mockResolvedValueOnce(mockOrderIds);

    vi.mocked(orderRepository.getOrderById).mockImplementation(
      async (id) =>
        ({
          id,
          status: 'pending',
          sellerId: mockSellerId,
          buyerId: 'buyer_123',
          stripeSessionId: 'cs_test',
        }) as any,
    );

    vi.mocked(orderRepository.updateOrderToCanceled).mockResolvedValue({} as any);

    await batchCancelPendingOrders(mockProductId, mockReason, mockSellerId);

    expect(orderRepository.getPendingOrdersByProductId).toHaveBeenCalledWith(mockProductId);

    expect(orderRepository.updateOrderToCanceled).toHaveBeenCalledTimes(3);
    expect(orderRepository.updateOrderToCanceled).toHaveBeenNthCalledWith(1, 'order_1', mockReason);
    expect(orderRepository.updateOrderToCanceled).toHaveBeenNthCalledWith(2, 'order_2', mockReason);
    expect(orderRepository.updateOrderToCanceled).toHaveBeenNthCalledWith(3, 'order_3', mockReason);
  });

  it('should continue processing the batch even if one cancellation fails', async () => {
    const mockOrderIds = ['order_success', 'order_fail'];
    vi.mocked(orderRepository.getPendingOrdersByProductId).mockResolvedValueOnce(mockOrderIds);

    vi.mocked(orderRepository.getOrderById)
      .mockResolvedValueOnce({
        id: 'order_success',
        status: 'pending',
        sellerId: mockSellerId,
        buyerId: 'buyer_123',
        stripeSessionId: 'cs_test',
      } as any)
      .mockRejectedValueOnce(new Error('Database Failure'));

    await expect(
      batchCancelPendingOrders(mockProductId, mockReason, mockSellerId),
    ).resolves.toBeUndefined();

    expect(orderRepository.getOrderById).toHaveBeenCalledTimes(2);
    expect(orderRepository.updateOrderToCanceled).toHaveBeenCalledTimes(1);
  });
});

describe('OrderService - rescheduleOrder', () => {
  const mockOrder = {
    id: 'order_456',
    buyerId: 'buyer_1',
    sellerId: 'seller_1',
    status: 'pending',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should update scheduled time and notify seller if buyer requests', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

    const newTime = '2025-12-01T12:00:00.000Z';
    await rescheduleOrder('order_456', newTime, 'buyer_1');

    expect(orderRepository.updateOrderScheduleTime).toHaveBeenCalledWith(
      'order_456',
      new Date(newTime),
    );
    expect(sendPushNotification).toHaveBeenCalledWith(
      'seller_1',
      'Order Rescheduled 🕒',
      expect.stringContaining('buyer has requested a new time'),
    );
  });

  it('should update scheduled time and notify buyer if seller requests', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

    const newTime = '2025-12-01T15:00:00.000Z';
    await rescheduleOrder('order_456', newTime, 'seller_1');

    expect(orderRepository.updateOrderScheduleTime).toHaveBeenCalledWith(
      'order_456',
      new Date(newTime),
    );
    expect(sendPushNotification).toHaveBeenCalledWith(
      'buyer_1',
      'Order Rescheduled 🕒',
      expect.stringContaining('seller has requested a new time'),
    );
  });

  it('should throw HTTPException 400 if order is not pending', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce({
      ...mockOrder,
      status: 'completed',
    } as any);

    await expect(
      rescheduleOrder('order_456', '2025-12-01T12:00:00.000Z', 'buyer_1'),
    ).rejects.toThrow(
      new HTTPException(400, { message: 'Only pending orders can be rescheduled' }),
    );

    expect(orderRepository.updateOrderScheduleTime).not.toHaveBeenCalled();
  });

  it('should throw HTTPException 404 if the order does not exist', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(null as any);

    await expect(
      rescheduleOrder('invalid_id', '2025-12-01T12:00:00.000Z', 'buyer_1'),
    ).rejects.toThrow(new HTTPException(404, { message: 'Order not found' }));
  });

  it('should throw HTTPException 404 if a user not part of the order attempts to reschedule', async () => {
    vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

    await expect(
      rescheduleOrder('order_456', '2025-12-01T12:00:00.000Z', 'random_hacker'),
    ).rejects.toThrow(new HTTPException(404, { message: 'Unauthorized' }));
  });
});

describe('OrderService - getOrders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should call repository with parsed timeframeDays and pagination params when timeframe is provided', async () => {
    vi.mocked(orderRepository.getOrders).mockResolvedValueOnce({ items: [], total: 0 });

    const result = await getOrders('user_1', 'buyer', ['pending'], '30days', undefined, 1, 10, 0);

    expect(orderRepository.getOrders).toHaveBeenCalledWith({
      userId: 'user_1',
      role: 'buyer',
      statuses: ['pending'],
      timeframeDays: 30,
      limit: 10,
      offset: 0,
    });

    expect(result.meta).toEqual({
      total: 0,
      page: 1,
      limit: 10,
      totalPages: 0,
    });
  });

  it('should call repository without timeframeDays and return valid pagination meta', async () => {
    vi.mocked(orderRepository.getOrders).mockResolvedValueOnce({
      items: [{ id: 'order_1' } as any],
      total: 25,
    });

    const result = await getOrders('user_2', 'seller', undefined, undefined, undefined, 2, 20, 20);

    expect(orderRepository.getOrders).toHaveBeenCalledWith({
      userId: 'user_2',
      role: 'seller',
      status: undefined,
      timeframeDays: undefined,
      limit: 20,
      offset: 20,
    });

    expect(result.data).toHaveLength(1);
    expect(result.meta).toEqual({
      total: 25,
      page: 2,
      limit: 20,
      totalPages: 2, // Math.ceil(25 / 20)
    });
  });

  it('should call repository without timeframeDays if timeframe format is invalid', async () => {
    vi.mocked(orderRepository.getOrders).mockResolvedValueOnce({ items: [], total: 0 });

    await getOrders('user_3', 'buyer', undefined, 'invalid_string', undefined, 1, 15, 0);

    expect(orderRepository.getOrders).toHaveBeenCalledWith({
      userId: 'user_3',
      role: 'buyer',
      status: undefined,
      timeframeDays: undefined,
      limit: 15,
      offset: 0,
    });
  });
});

describe('OrderService - getSellerPayouts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should correctly parse timeframe, fetch paginated data, and map payout items', async () => {
    const mockDate = new Date('2025-01-01T12:00:00Z');

    vi.mocked(orderRepository.getPayoutHistory).mockResolvedValueOnce({
      items: [
        {
          date: mockDate,
          buyerName: 'Alice Buyer',
          productName: 'Organic Carrots',
          quantityOz: '32',
          pricePerOz: '1.50',
        },
      ],
      total: 12,
    } as any);

    const result = await getSellerPayouts('seller_123', '30days', 1, 10, 0);

    expect(orderRepository.getPayoutHistory).toHaveBeenCalledWith(
      'seller_123',
      expect.any(Date),
      10,
      0,
    );

    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toEqual({
      date: '2025-01-01T12:00:00.000Z',
      buyerName: 'Alice Buyer',
      productName: 'Organic Carrots',
      quantityLbs: 2, // 32 oz / 16
      amountDollars: 48, // 32 oz * $1.50
    });

    expect(result.meta).toEqual({
      total: 12,
      page: 1,
      limit: 10,
      totalPages: 2, // Math.ceil(12 / 10)
    });
  });

  it('should fallback to 90 days if timeframe is invalid or omitted, handle null fields gracefully, and process offsets', async () => {
    vi.mocked(orderRepository.getPayoutHistory).mockResolvedValueOnce({
      items: [
        {
          date: null,
          buyerName: null,
          productName: null,
          quantityOz: '16',
          pricePerOz: '2.00',
        },
      ],
      total: 5,
    } as any);

    const result = await getSellerPayouts('seller_123', 'invalid_frame', 2, 5, 5);

    expect(orderRepository.getPayoutHistory).toHaveBeenCalledWith(
      'seller_123',
      expect.any(Date),
      5,
      5,
    );

    expect(result.data).toHaveLength(1);
    expect(result.data[0].buyerName).toBe('Unknown');
    expect(result.data[0].productName).toBe('Unknown');
    expect(result.data[0].quantityLbs).toBe(1);
    expect(result.data[0].amountDollars).toBe(32);
    expect(result.data[0].date).toBeDefined();

    expect(result.meta).toEqual({
      total: 5,
      page: 2,
      limit: 5,
      totalPages: 1,
    });
  });
});

describe('OrderService - getOrderDetails', () => {
  const mockOrderWithItems = {
    id: 'order_123',
    buyerId: 'buyer_1',
    sellerId: 'seller_1',
    status: 'pending',
    stripeSessionId: 'cs_test_123',
    items: [
      {
        productId: 'prod_1',
        productName: 'Carrots',
        quantityOz: '16',
        pricePerOz: '0.5',
        images: ['https://carrot-1-image.jpg', 'https://carrot-1-image-2.jpg'],
      },
    ],
  };

  const mockBuyer = {
    id: 'buyer_1',
    name: 'Buyer Bob',
    email: 'bob@test.com',
    stripeAccountId: 'acct_1',
    image: 'https://buyer-1-profile-image.jpg',
    lat: 30.0,
    lng: 23.9,
  };
  const mockSeller = {
    id: 'seller_1',
    name: 'Seller Sam',
    email: 'sam@test.com',
    stripeAccountId: 'acct_2',
    image: 'https://seller-1-profile-image.jpg',
    lat: 20.0,
    lng: 13.9,
  };
  const mockReview = {
    id: 'rev_1',
    sellerId: 'seller_1',
    buyerId: 'buyer_1',
    orderId: 'order_123',
    rating: 5,
    comment: 'Wonderful fresh produce!',
    createdAt: new Date().toISOString(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should successfully return order details with review for the buyer without sensitive fields', async () => {
    vi.mocked(orderRepository.getOrderWithItemsById).mockResolvedValueOnce(
      mockOrderWithItems as any,
    );
    vi.mocked(userRepository.findById)
      .mockResolvedValueOnce(mockBuyer as any) // first call (buyer)
      .mockResolvedValueOnce(mockSeller as any); // second call (seller)
    vi.mocked(reviewRepository.findByOrderAndBuyer).mockResolvedValueOnce(mockReview as any);

    const result = await getOrderDetails('order_123', 'buyer_1');

    expect(orderRepository.getOrderWithItemsById).toHaveBeenCalledWith('order_123');
    expect(userRepository.findById).toHaveBeenCalledTimes(2);
    expect(reviewRepository.findByOrderAndBuyer).toHaveBeenCalledWith('order_123', 'buyer_1');

    // Ensure stripeSessionId is stripped
    expect((result as any).stripeSessionId).toBeUndefined();
    expect(result.id).toBe('order_123');
    expect(result.items).toHaveLength(1);

    // Ensure sensitive user data is stripped & review is included
    expect(result.buyer?.name).toBe('Buyer Bob');
    expect(result.buyer?.location.lat).toBe(30.0);
    expect((result.buyer as any).stripeAccountId).toBeUndefined();
    expect(result.seller?.name).toBe('Seller Sam');
    expect(result.seller?.location.lat).toBe(20.0);
    expect(result.review).toEqual(mockReview);
  });

  it('should successfully return order details for the seller with null review if none exists', async () => {
    vi.mocked(orderRepository.getOrderWithItemsById).mockResolvedValueOnce(
      mockOrderWithItems as any,
    );
    vi.mocked(userRepository.findById).mockResolvedValue(null as any);
    vi.mocked(reviewRepository.findByOrderAndBuyer).mockResolvedValueOnce(null as any);

    const result = await getOrderDetails('order_123', 'seller_1');

    expect(result.id).toBe('order_123');
    expect(result.buyer).toBeNull();
    expect(result.seller).toBeNull();
    expect(result.review).toBeNull();
  });

  it('should throw an HTTPException 404 if the order does not exist', async () => {
    vi.mocked(orderRepository.getOrderWithItemsById).mockResolvedValueOnce(null);

    await expect(getOrderDetails('invalid_id', 'buyer_1')).rejects.toThrow(
      new HTTPException(404, { message: 'Order not found' }),
    );
  });

  it('should throw an HTTPException 404 if the requesting user is neither buyer nor seller', async () => {
    vi.mocked(orderRepository.getOrderWithItemsById).mockResolvedValueOnce(
      mockOrderWithItems as any,
    );

    await expect(getOrderDetails('order_123', 'random_hacker')).rejects.toThrow(
      new HTTPException(404, { message: 'Order not found' }),
    );
  });
});

describe('OrderService - batchCancelAllPendingOrdersPlacedByUser', () => {
  const mockBuyerId = 'buyer_999';
  const mockReason = 'Account deletion requested by user.';

  const mockLogger = {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should exit early if no pending orders are found for the user', async () => {
    vi.mocked(orderRepository.getPendingOrdersByBuyerId).mockResolvedValueOnce([]);

    await batchCancelAllPendingOrdersPlacedByUser(mockBuyerId, mockReason, mockLogger);

    expect(orderRepository.getPendingOrdersByBuyerId).toHaveBeenCalledWith(mockBuyerId);
    expect(orderRepository.getOrderById).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith({ buyerId: mockBuyerId }, expect.any(String));
  });

  it('should successfully batch cancel all pending orders when no errors occur', async () => {
    const mockOrderIds = ['order_user_1', 'order_user_2'];
    vi.mocked(orderRepository.getPendingOrdersByBuyerId).mockResolvedValueOnce(mockOrderIds);

    vi.mocked(orderRepository.getOrderById).mockImplementation(
      async (id) =>
        ({
          id,
          status: 'pending',
          sellerId: 'seller_abc',
          buyerId: mockBuyerId,
          stripeSessionId: 'cs_test_123',
        }) as any,
    );

    vi.mocked(orderRepository.updateOrderToCanceled).mockResolvedValue({} as any);

    await batchCancelAllPendingOrdersPlacedByUser(mockBuyerId, mockReason, mockLogger);

    expect(orderRepository.getPendingOrdersByBuyerId).toHaveBeenCalledWith(mockBuyerId);
    expect(orderRepository.updateOrderToCanceled).toHaveBeenCalledTimes(2);
    expect(orderRepository.updateOrderToCanceled).toHaveBeenNthCalledWith(
      1,
      'order_user_1',
      mockReason,
    );
    expect(orderRepository.updateOrderToCanceled).toHaveBeenNthCalledWith(
      2,
      'order_user_2',
      mockReason,
    );

    expect(mockLogger.info).to.have.been.calledWith(
      { buyerId: mockBuyerId, count: 2 },
      'All user-placed pending orders successfully canceled',
    );
  });

  it('should handle partial failures gracefully and log an error summary', async () => {
    const mockOrderIds = ['order_will_succeed', 'order_will_fail'];
    vi.mocked(orderRepository.getPendingOrdersByBuyerId).mockResolvedValueOnce(mockOrderIds);

    vi.mocked(orderRepository.getOrderById)
      .mockResolvedValueOnce({
        id: 'order_will_succeed',
        status: 'pending',
        sellerId: 'seller_abc',
        buyerId: mockBuyerId,
        stripeSessionId: 'cs_test_123',
      } as any)
      .mockRejectedValueOnce(new Error('Stripe or Database connection timeout'));

    await batchCancelAllPendingOrdersPlacedByUser(mockBuyerId, mockReason, mockLogger);

    expect(orderRepository.getOrderById).toHaveBeenCalledTimes(2);

    expect(orderRepository.updateOrderToCanceled).toHaveBeenCalledTimes(1);

    expect(mockLogger.error).toHaveBeenCalledWith(
      { buyerId: mockBuyerId, failureCount: 1, total: 2 },
      'Batch buyer order cancellation completed with partial failures',
    );
  });
});

describe('OrderService - Reporting and Disputing', () => {
  const mockOrder = {
    id: 'order_123',
    buyerId: 'buyer_1',
    sellerId: 'seller_1',
    status: 'pending',
    scheduledTime: '2026-05-15T12:00:00Z',
    statusUpdatedAt: null,
    updatedAt: '2026-05-15T10:00:00Z',
    buyerReport: null,
    sellerReport: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Set a consistent current time: 2 hours after scheduledTime (14:00:00Z)
    vi.setSystemTime(new Date('2026-05-15T14:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('reportOrderStatus', () => {
    it('should throw 404 if order is not found', async () => {
      vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(null as any);

      await expect(
        reportOrderStatus('invalid_id', 'buyer_1', { report: 'received' }),
      ).rejects.toThrow(new HTTPException(404, { message: 'Order not found' }));

      expect(orderRepository.updateBuyerReport).not.toHaveBeenCalled();
    });

    it('should throw 403 if user is neither buyer nor seller', async () => {
      vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

      await expect(
        reportOrderStatus('order_123', 'random_user', { report: 'received' }),
      ).rejects.toThrow(new HTTPException(403, { message: 'Forbidden' }));
    });

    describe('Buyer reporting', () => {
      it('should throw 400 if buyer tries to report before scheduled time', async () => {
        // Current time set to 10:00 AM, scheduled at 12:00 PM (hoursSinceScheduled = -2)
        vi.setSystemTime(new Date('2026-05-15T10:00:00Z'));
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

        await expect(
          reportOrderStatus('order_123', 'buyer_1', { report: 'received' }),
        ).rejects.toThrow(
          new HTTPException(400, { message: 'Cannot report status before scheduled time' }),
        );
      });

      it('should throw 400 if buyer reporting window of 24 hours has passed', async () => {
        // Current time set to 26 hours after scheduled time
        vi.setSystemTime(new Date('2026-05-16T14:00:00Z'));
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

        await expect(
          reportOrderStatus('order_123', 'buyer_1', { report: 'received' }),
        ).rejects.toThrow(
          new HTTPException(400, { message: 'Buyer reporting window (24 hours) has passed' }),
        );
      });

      it('should allow buyer to report received and update status to completed', async () => {
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);
        vi.mocked(orderRepository.updateBuyerReport).mockResolvedValueOnce({
          ...mockOrder,
          buyerReport: 'received',
          status: 'completed',
        } as any);

        const result = await reportOrderStatus('order_123', 'buyer_1', { report: 'received' });

        expect(orderRepository.updateBuyerReport).toHaveBeenCalledWith(
          'order_123',
          'received',
          'completed',
        );
        expect(result.status).toBe('completed');
      });

      it('should allow buyer to report not_received without changing status', async () => {
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);
        vi.mocked(orderRepository.updateBuyerReport).mockResolvedValueOnce({
          ...mockOrder,
          buyerReport: 'not_received',
        } as any);

        const result = await reportOrderStatus('order_123', 'buyer_1', {
          report: 'not_received',
        });

        expect(orderRepository.updateBuyerReport).toHaveBeenCalledWith('order_123', 'not_received');
        expect(result.buyerReport).toBe('not_received');
      });
    });

    describe('Seller reporting', () => {
      it('should throw 400 if seller reports before buyer window (24h) has passed', async () => {
        // Current time is 2 hours after scheduled time (<= 24h)
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

        await expect(
          reportOrderStatus('order_123', 'seller_1', { report: 'fulfilled' } as any),
        ).rejects.toThrow(
          new HTTPException(400, {
            message: 'Must wait for buyer reporting window (24h) to pass before seller reporting',
          }),
        );
      });

      it('should allow seller to report fulfilled after 24h if buyer did not report', async () => {
        // Set current time to 25 hours after scheduled time
        vi.setSystemTime(new Date('2026-05-16T13:00:00Z'));
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);
        vi.mocked(orderRepository.updateSellerReport).mockResolvedValueOnce({
          ...mockOrder,
          sellerReport: 'fulfilled',
          status: 'completed',
        } as any);

        const result = await reportOrderStatus('order_123', 'seller_1', {
          report: 'fulfilled',
        } as any);

        expect(orderRepository.updateSellerReport).toHaveBeenCalledWith(
          'order_123',
          'fulfilled',
          'completed',
        );
        expect(result.sellerReport).toBe('fulfilled');
        expect(result.status).toBe('completed');
      });
    });
  });

  describe('disputeOrder', () => {
    it('should throw 404 if order does not exist', async () => {
      vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(null as any);

      await expect(disputeOrder('invalid_id', 'buyer_1')).rejects.toThrow(
        new HTTPException(404, { message: 'Order not found' }),
      );
    });

    it('should throw 403 if user is neither buyer nor seller', async () => {
      vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

      await expect(disputeOrder('order_123', 'random_user')).rejects.toThrow(
        new HTTPException(403, { message: 'Forbidden' }),
      );
    });

    it('should throw 400 if dispute window exceeds 48 hours', async () => {
      // Set current time to 50 hours after statusUpdatedAt/updatedAt
      vi.setSystemTime(new Date('2026-05-17T12:00:00Z'));
      vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce({
        ...mockOrder,
        sellerReport: 'fulfilled',
      } as any);

      await expect(disputeOrder('order_123', 'buyer_1')).rejects.toThrow(
        new HTTPException(400, { message: 'Dispute window has closed (48 hours exceeded)' }),
      );
    });

    describe('Buyer disputing', () => {
      it('should throw 400 if buyer disputes when seller has not reported and order is not completed', async () => {
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

        await expect(disputeOrder('order_123', 'buyer_1')).rejects.toThrow(
          new HTTPException(400, {
            message: 'Buyer can only dispute if seller reported or order was auto completed',
          }),
        );
      });

      it('should allow buyer to dispute if seller has reported', async () => {
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce({
          ...mockOrder,
          sellerReport: 'fulfilled',
        } as any);
        vi.mocked(orderRepository.disputeOrder).mockResolvedValueOnce({
          ...mockOrder,
          status: 'disputed',
        } as any);

        const result = await disputeOrder('order_123', 'buyer_1');

        expect(orderRepository.disputeOrder).toHaveBeenCalledWith('order_123');
        expect(result.status).toBe('disputed');
      });
    });

    describe('Seller disputing', () => {
      it('should throw 400 if seller disputes when buyer has not reported', async () => {
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce(mockOrder as any);

        await expect(disputeOrder('order_123', 'seller_1')).rejects.toThrow(
          new HTTPException(400, {
            message: 'Seller can only dispute if buyer reported',
          }),
        );
      });

      it('should allow seller to dispute if buyer has reported', async () => {
        vi.mocked(orderRepository.getOrderById).mockResolvedValueOnce({
          ...mockOrder,
          buyerReport: 'not_received',
        } as any);
        vi.mocked(orderRepository.disputeOrder).mockResolvedValueOnce({
          ...mockOrder,
          status: 'disputed',
        } as any);

        const result = await disputeOrder('order_123', 'seller_1');

        expect(orderRepository.disputeOrder).toHaveBeenCalledWith('order_123');
        expect(result.status).toBe('disputed');
      });
    });
  });
});
