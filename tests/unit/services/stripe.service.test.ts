import { describe, it, expect, vi, beforeEach, Mocked, afterEach } from 'vitest';
import { HTTPException } from 'hono/http-exception';
import type Stripe from 'stripe';

import { noopLogger } from '../../../src/interfaces/logger.interface.js';
import {
  __setStripeClient,
  generateStripeOnboardLink,
  refundCheckoutSession,
  processStripeWebhookEvent,
  updateStripeSubscriptionQuantity,
  createCheckoutSession,
  handleInvoicePaid,
  findOrderByCharge,
  handleChargeDisputeCreated,
  handleChargeRefunded,
  handleSubscriptionUpdated,
  getStripeOnboardingStatus,
} from '../../../src/services/stripe.service.js';
import { assertNoActiveSubscription } from '../../../src/services/subscription.service.js';
import { userRepository } from '../../../src/repositories/user.repository.js';
import { updateInternalStripeAccountId } from '../../../src/services/user.service.js';
import { orderRepository } from '../../../src/repositories/order.repository.js';
import { sendPushNotification } from '../../../src/services/notification.service.js';
import { cartRepository } from '../../../src/repositories/cart.repository.js';
import { subscriptionRepository } from '../../../src/repositories/subscription.repository.js';

const mockStripe = {
  accounts: {
    create: vi.fn().mockResolvedValue({ id: 'acct_test' }),
    retrieve: vi.fn().mockResolvedValue({ details_submitted: true, charges_enabled: true }),
  },
  accountLinks: {
    create: vi.fn().mockResolvedValue({ url: 'test_url' }),
  },
  subscriptions: {
    update: vi.fn(),
    cancel: vi.fn(),
    retrieve: vi.fn().mockResolvedValue({
      items: { data: [{ id: 'si_item_123' }] },
    }),
  },
  subscriptionItems: {
    update: vi.fn(),
  },
  checkout: {
    sessions: {
      retrieve: vi.fn().mockResolvedValue({
        id: 'cs_test',
        payment_intent: {
          id: 'pi_test',
          latest_charge: {
            id: 'ch_test',
            receipt_url: 'https://stripe.com/receipt',
          },
        },
      }),
      create: vi.fn().mockResolvedValue({ url: 'https://stripe.com/checkout/session_123' }),
      list: vi.fn().mockResolvedValue({ data: [] }),
    },
  },
  refunds: {
    create: vi.fn(),
  },
  charges: {
    retrieve: vi.fn(),
  },
} as unknown as Mocked<Stripe>;

vi.mock('../../../src/services/subscription.service.js', () => ({
  assertNoActiveSubscription: vi.fn(),
}));

vi.mock('../../../src/repositories/user.repository.js', () => ({
  userRepository: {
    findById: vi.fn(),
    updateStripeOnboardingStatus: vi.fn(),
  },
}));

vi.mock('../../../src/services/user.service.js', () => ({
  updateInternalStripeAccountId: vi.fn(),
}));

vi.mock('../../../src/repositories/order.repository.js', () => ({
  orderRepository: {
    fulfillCheckoutSession: vi.fn(),
    fulfillRecurringSubscription: vi.fn(),
    getOrderByStripeId: vi.fn(),
    updateOrderStatus: vi.fn(),
    updateOrderToCanceled: vi.fn(),
  },
}));

vi.mock('../../../src/repositories/cart.repository.js', () => ({
  cartRepository: {
    getActiveCart: vi.fn(),
    getCheckoutGroup: vi.fn(),
  },
}));

vi.mock('../../../src/services/notification.service.js', () => ({
  sendPushNotification: vi.fn(),
}));

vi.mock('../../../src/repositories/subscription.repository.js', () => ({
  subscriptionRepository: {
    updateSubscriptionDataByStripeId: vi.fn(),
  },
}));

describe('StripeService - generateStripeOnboardLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should throw a 404 if the user is not found', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce(null);

    await expect(generateStripeOnboardLink('missing_user')).rejects.toThrow(HTTPException);
  });

  it('should create a Stripe account and link if user does NOT have a stripeAccountId', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      id: 'user_1',
      stripeAccountId: null,
    } as any);

    vi.mocked(mockStripe.accounts.create).mockResolvedValueOnce({
      id: 'acct_new123',
    } as any);

    vi.mocked(mockStripe.accountLinks.create).mockResolvedValueOnce({
      url: 'https://connect.stripe.com/onboard',
    } as any);

    const url = await generateStripeOnboardLink('user_1');

    expect(mockStripe.accounts.create).toHaveBeenCalledWith({
      type: 'express',
      country: 'US',
      capabilities: { transfers: { requested: true } },
    });

    expect(updateInternalStripeAccountId).toHaveBeenCalledWith('user_1', 'acct_new123');

    expect(mockStripe.accountLinks.create).toHaveBeenCalledWith({
      account: 'acct_new123',
      refresh_url: 'http://localhost:3000/onboarding/stripe-refresh',
      return_url: 'http://localhost:3000/onboarding/stripe-return',
      type: 'account_onboarding',
    });

    expect(url).toBe('https://connect.stripe.com/onboard');
  });

  it('should skip creating a Stripe account and ONLY generate link if user ALREADY has a stripeAccountId', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      id: 'user_2',
      stripeAccountId: 'acct_existing999',
    } as any);

    vi.mocked(mockStripe.accountLinks.create).mockResolvedValueOnce({
      url: 'https://connect.stripe.com/resume-onboard',
    } as any);

    const url = await generateStripeOnboardLink('user_2');

    expect(mockStripe.accounts.create).not.toHaveBeenCalled();
    expect(updateInternalStripeAccountId).not.toHaveBeenCalled();

    expect(mockStripe.accountLinks.create).toHaveBeenCalledWith({
      account: 'acct_existing999',
      refresh_url: 'http://localhost:3000/onboarding/stripe-refresh',
      return_url: 'http://localhost:3000/onboarding/stripe-return',
      type: 'account_onboarding',
    });

    expect(url).toBe('https://connect.stripe.com/resume-onboard');
  });
});

describe('StripeService - getStripeOnboardingStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __setStripeClient(mockStripe);
  });

  it('should return { isComplete: false } if user is not found', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce(null);

    const result = await getStripeOnboardingStatus('missing_user');

    expect(result).toEqual({ isComplete: false });
    expect(userRepository.findById).toHaveBeenCalledWith('missing_user');
  });

  it('should return { isComplete: false } if user has no stripeAccountId', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      id: 'user_1',
      stripeAccountId: null,
      stripeOnboardingComplete: false,
    } as any);

    const result = await getStripeOnboardingStatus('user_1');

    expect(result).toEqual({ isComplete: false });
  });

  it('should return { isComplete: true } immediately without calling Stripe if already complete in DB', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      id: 'user_2',
      stripeAccountId: 'acct_123',
      stripeOnboardingComplete: true,
    } as any);

    const result = await getStripeOnboardingStatus('user_2');

    expect(result).toEqual({ isComplete: true });
    expect(mockStripe.accounts.retrieve).not.toHaveBeenCalled();
  });

  it('should retrieve status from Stripe, update DB, and return true when onboarding is complete on Stripe', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      id: 'user_3',
      stripeAccountId: 'acct_456',
      stripeOnboardingComplete: false,
    } as any);

    vi.mocked(userRepository.updateStripeOnboardingStatus).mockResolvedValueOnce(undefined as any);

    vi.mocked(mockStripe.accounts.retrieve).mockResolvedValueOnce({
      id: 'acct_456',
      details_submitted: true,
      charges_enabled: true,
    } as any);

    const result = await getStripeOnboardingStatus('user_3');

    expect(mockStripe.accounts.retrieve).toHaveBeenCalledWith('acct_456');
    expect(userRepository.updateStripeOnboardingStatus).toHaveBeenCalledWith('acct_456', true);
    expect(result).toEqual({ isComplete: true });
  });

  it('should retrieve status from Stripe and return false without updating DB if details are incomplete', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      id: 'user_4',
      stripeAccountId: 'acct_789',
      stripeOnboardingComplete: false,
    } as any);

    vi.mocked(mockStripe.accounts.retrieve).mockResolvedValueOnce({
      id: 'acct_789',
      details_submitted: true,
      charges_enabled: false,
    } as any);

    const result = await getStripeOnboardingStatus('user_4');

    expect(mockStripe.accounts.retrieve).toHaveBeenCalledWith('acct_789');
    expect(userRepository.updateStripeOnboardingStatus).not.toHaveBeenCalled();
    expect(result).toEqual({ isComplete: false });
  });
});

describe('StripeService - processStripeWebhookEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should process account.updated event and update onboarding status', async () => {
    userRepository.updateStripeOnboardingStatus = vi.fn().mockResolvedValue(undefined);

    const event = {
      type: 'account.updated',
      data: {
        object: {
          id: 'acct_123',
          details_submitted: true,
          charges_enabled: true,
        },
      },
    } as unknown as Stripe.Event;

    await processStripeWebhookEvent(event);

    expect(userRepository.updateStripeOnboardingStatus).toHaveBeenCalledWith('acct_123', true);
  });

  it('should process checkout.session.completed event and fulfill order', async () => {
    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      id: 'buyer_1',
      name: 'Alice Smith',
    } as any);

    const event = {
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_123',
          subscription: 'sub_stripe_abc123',
          amount_total: 1500,
          metadata: {
            buyerId: 'buyer_1',
            sellerId: 'seller_1',
            reservationIds: 'res_1,res_2',
            fulfillmentType: 'pickup',
            scheduledTime: '2026-05-15T12:00:00Z',
          },
        },
      },
    } as unknown as Stripe.Event;

    await processStripeWebhookEvent(event);

    expect(orderRepository.fulfillCheckoutSession).toHaveBeenCalledWith({
      buyerId: 'buyer_1',
      sellerId: 'seller_1',
      stripeSessionId: 'cs_test_123',
      stripeSubscriptionId: 'sub_stripe_abc123',
      stripeReceiptUrl: 'https://stripe.com/receipt',
      totalAmount: 15,
      fulfillmentType: 'pickup',
      scheduledTime: new Date('2026-05-15T12:00:00Z'),
      reservationIds: ['res_1', 'res_2'],
    });

    expect(sendPushNotification).toHaveBeenCalledWith(
      'seller_1',
      'New Order Received! 🥬',
      'New order from Alice! Open the app to view details.',
    );
  });

  it('should skip checkout.session.completed if missing essential metadata', async () => {
    const event = {
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_missing_meta',
          metadata: {
            buyerId: 'buyer_1', // Missing sellerId and reservationIds
          },
        },
      },
    } as unknown as Stripe.Event;

    await processStripeWebhookEvent(event);

    expect(orderRepository.fulfillCheckoutSession).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it('should process invoice.paid and fulfill recurring subscription', async () => {
    const event = {
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_123',
          amount_paid: 2000,
          hosted_invoice_url: 'https://stripe.com/invoice_url',
          billing_reason: 'subscription_cycle',
          lines: {
            data: [{ subscription: 'sub_test_paid' }],
          },
        },
      },
    } as unknown as Stripe.Event;

    await processStripeWebhookEvent(event);

    expect(orderRepository.fulfillRecurringSubscription).toHaveBeenCalledWith({
      stripeSubscriptionId: 'sub_test_paid',
      stripeInvoiceId: 'in_123',
      stripeReceiptUrl: 'https://stripe.com/invoice_url',
      totalAmount: 20,
    });
  });

  it('should skip invoice.paid if billing reason is subscription_create', async () => {
    const event = {
      type: 'invoice.paid',
      data: {
        object: {
          billing_reason: 'subscription_create',
          lines: { data: [{ subscription: 'sub_test_initial' }] },
        },
      },
    } as unknown as Stripe.Event;

    await processStripeWebhookEvent(event);

    expect(orderRepository.fulfillRecurringSubscription).not.toHaveBeenCalled();
  });

  it('should process invoice.payment_failed and pause subscription', async () => {
    const event = {
      type: 'invoice.payment_failed',
      data: {
        object: {
          lines: {
            data: [{ subscription: 'sub_failed_123' }],
          },
        },
      },
    } as unknown as Stripe.Event;

    await processStripeWebhookEvent(event);

    expect(subscriptionRepository.updateSubscriptionDataByStripeId).toHaveBeenCalledWith(
      'sub_failed_123',
      {
        status: 'paused',
        cancelReason: 'Payment failed',
      },
    );
  });

  it('should process customer.subscription.deleted and cancel subscription', async () => {
    const event = {
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_deleted_123',
        },
      },
    } as unknown as Stripe.Event;

    await processStripeWebhookEvent(event);

    expect(subscriptionRepository.updateSubscriptionDataByStripeId).toHaveBeenCalledWith(
      'sub_deleted_123',
      {
        status: 'canceled',
        cancelReason: 'Canceled by billing provider',
      },
    );
  });
});

describe('StripeService - refundCheckoutSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should issue a full refund if payment intent exists', async () => {
    vi.mocked(mockStripe.checkout.sessions.retrieve).mockResolvedValueOnce({
      id: 'cs_123',
      payment_intent: 'pi_123',
    } as any);

    await refundCheckoutSession('cs_123');

    expect(mockStripe.checkout.sessions.retrieve).toHaveBeenCalledWith('cs_123');
    expect(mockStripe.refunds.create).toHaveBeenCalledWith({ payment_intent: 'pi_123' });
  });

  it('should throw an HTTPException if payment intent is missing', async () => {
    vi.mocked(mockStripe.checkout.sessions.retrieve).mockResolvedValueOnce({
      id: 'cs_123',
      payment_intent: null,
    } as any);

    await expect(refundCheckoutSession('cs_123')).rejects.toThrow(HTTPException);
    expect(mockStripe.refunds.create).not.toHaveBeenCalled();
  });
});

describe('StripeService - updateStripeSubscriptionQuantity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should retrieve the subscription, find the item ID, and update quantity safely without proration', async () => {
    await updateStripeSubscriptionQuantity('sub_abc123', 15.6); // 15.6 should round to 16

    expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_abc123');
    expect(mockStripe.subscriptionItems.update).toHaveBeenCalledWith('si_item_123', {
      quantity: 16,
      proration_behavior: 'none',
    });
  });
});

describe('StripeService - createCheckoutSession', () => {
  const mockBuyerId = 'buyer_123';
  const mockGroupId = 'group_abc_123';
  const mockPayload = { groupId: mockGroupId };
  const FAKE_NOW = '2026-04-27T12:00:00.000Z';

  const mockSellerUser = {
    id: 'seller_1',
    stripeAccountId: 'acct_seller123',
    stripeOnboardingComplete: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FAKE_NOW));

    // Set default envs
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    process.env.PLATFORM_FEE_PERCENT = '0.02'; // 2%
    process.env.SUBSCRIPTION_DISCOUNT_PERCENT = '10'; // 10%

    __setStripeClient(mockStripe);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should throw 400 if the checkout group is not found or empty', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([]);

    await expect(createCheckoutSession(mockBuyerId, mockPayload)).rejects.toThrow(
      new HTTPException(400, { message: 'Checkout group not found or has expired.' }),
    );
  });

  it('should throw 400 if a product in the group is no longer active', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        product: { title: 'Tomatoes', status: 'archived', availableBy: new Date(FAKE_NOW) },
        seller: { id: 'seller_1' },
        reservation: { quantityOz: '10' },
        group: { isSubscription: false },
      } as any,
    ]);

    await expect(createCheckoutSession(mockBuyerId, mockPayload)).rejects.toThrow(
      new HTTPException(400, { message: 'Product is no longer available: Tomatoes' }),
    );
  });

  it('should create a ONE-TIME payment session with delivery fees and platform fee amount', async () => {
    // Setup Group Data
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: { id: mockGroupId, isSubscription: false, fulfillmentType: 'delivery' },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Apples',
          status: 'active',
          pricePerOz: '0.50',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_1', quantityOz: '20' }, // $10.00 total
      } as any,
    ]);

    // Setup Seller
    vi.mocked(userRepository.findById).mockResolvedValueOnce(mockSellerUser as any);

    // Mock delivery fee vars
    process.env.DELIVERY_FEE_BASE = '5.00';
    process.env.DELIVERY_FEE_PER_MILE = '0.00'; // Keep it simple for math

    await createCheckoutSession(mockBuyerId, mockPayload);

    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'payment',
        line_items: expect.arrayContaining([
          expect.objectContaining({
            price_data: expect.objectContaining({ unit_amount: 1000 }),
            quantity: 1,
          }),
          expect.objectContaining({
            price_data: expect.objectContaining({ unit_amount: 500 }), // $5.00 Delivery Fee
            quantity: 1,
          }),
        ]),
        payment_intent_data: {
          application_fee_amount: 30, // 2% of ($10.00 + $5.00) = 0.02 * 1500 = 30 cents
          transfer_data: { destination: 'acct_seller123' },
        },
        metadata: expect.objectContaining({
          groupId: mockGroupId,
          fulfillmentType: 'delivery',
        }),
      }),
    );
  });

  it('should create a SUBSCRIPTION session with discounted prices and platform fee percent', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: {
          id: mockGroupId,
          isSubscription: true,
          frequencyDays: 7,
          fulfillmentType: 'pickup',
        },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Kale',
          status: 'active',
          pricePerOz: '1.00',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_sub_1', quantityOz: '10' },
      } as any,
    ]);

    vi.mocked(userRepository.findById).mockResolvedValueOnce(mockSellerUser as any);

    await createCheckoutSession(mockBuyerId, mockPayload);

    // Calculation: $1.00 - 10% discount = $0.90 (90 cents)
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'subscription',
        line_items: [
          {
            price_data: {
              currency: 'usd',
              product_data: { name: 'Kale', description: 'Recurring CSA Subscription' },
              unit_amount: 900,
              recurring: { interval: 'day', interval_count: 7 },
            },
            quantity: 1,
          },
        ],
        subscription_data: {
          application_fee_percent: 2, // 0.02 * 100
          transfer_data: { destination: 'acct_seller123' },
        },
      }),
    );
  });

  it('should set scheduledTime metadata to the furthest future product date', async () => {
    const pastDate = new Date('2026-04-20T10:00:00Z');
    const futureDate1 = new Date('2026-05-01T10:00:00Z');
    const futureDate2 = new Date('2026-05-15T10:00:00Z'); // LATEST DATE

    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: { id: mockGroupId, isSubscription: false, fulfillmentType: 'pickup' },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Early Carrots',
          status: 'active',
          pricePerOz: '0.50',
          availableBy: pastDate, // In the past relative to FAKE_NOW
        },
        reservation: { id: 'res_1', quantityOz: '1' },
      } as any,
      {
        group: { id: mockGroupId, isSubscription: false, fulfillmentType: 'pickup' },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Late Peppers',
          status: 'active',
          pricePerOz: '0.50',
          availableBy: futureDate2, // The latest one
        },
        reservation: { id: 'res_2', quantityOz: '1' },
      } as any,
      {
        group: { id: mockGroupId, isSubscription: false, fulfillmentType: 'pickup' },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Mid Apples',
          status: 'active',
          pricePerOz: '0.50',
          availableBy: futureDate1, // Intermediate future date
        },
        reservation: { id: 'res_3', quantityOz: '1' },
      } as any,
    ]);

    vi.mocked(userRepository.findById).mockResolvedValueOnce(mockSellerUser as any);

    await createCheckoutSession(mockBuyerId, mockPayload);

    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          scheduledTime: futureDate2.toISOString(),
        }),
      }),
    );
  });

  it('should set scheduledTime to "now" if all product dates are in the past', async () => {
    const pastDate = new Date('2026-04-10T10:00:00Z');

    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: { id: mockGroupId, isSubscription: false, fulfillmentType: 'pickup' },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Old Stock',
          status: 'active',
          pricePerOz: '0.50',
          availableBy: pastDate,
        },
        reservation: { id: 'res_1', quantityOz: '1' },
      } as any,
    ]);

    vi.mocked(userRepository.findById).mockResolvedValueOnce(mockSellerUser as any);

    await createCheckoutSession(mockBuyerId, mockPayload);

    // Should fall back to FAKE_NOW + 48 hours
    const now = new Date(FAKE_NOW);
    const fallBackDate = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          scheduledTime: fallBackDate.toISOString(),
        }),
      }),
    );
  });

  it('should throw 400 if the buyer is the seller of the checkout group', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: { id: mockGroupId, isSubscription: false, fulfillmentType: 'pickup' },
        seller: { id: mockBuyerId },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Own Apples',
          status: 'active',
          pricePerOz: '0.50',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_1', quantityOz: '10' },
      } as any,
    ]);

    await expect(createCheckoutSession(mockBuyerId, mockPayload)).rejects.toThrow(
      new HTTPException(400, {
        message: 'It is not possible to create an order for your own listing.',
      }),
    );

    expect(userRepository.findById).not.toHaveBeenCalled();
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('should allow checkout when the buyer differs from the seller', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: { id: mockGroupId, isSubscription: false, fulfillmentType: 'pickup' },
        seller: { id: 'other_seller_999' },
        buyer: { lat: 40, lng: -73 },
        product: {
          title: 'Other Apples',
          status: 'active',
          pricePerOz: '0.50',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_1', quantityOz: '10' },
      } as any,
    ]);

    vi.mocked(userRepository.findById).mockResolvedValueOnce({
      ...mockSellerUser,
      id: 'other_seller_999',
    } as any);

    await createCheckoutSession(mockBuyerId, mockPayload);

    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it('should throw 400 if a subscription checkout group contains more than one item', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: {
          id: mockGroupId,
          isSubscription: true,
          frequencyDays: 7,
          fulfillmentType: 'pickup',
        },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          id: 'prod_1',
          title: 'Kale',
          status: 'active',
          pricePerOz: '1.00',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_sub_1', quantityOz: '10' },
      } as any,
      {
        group: {
          id: mockGroupId,
          isSubscription: true,
          frequencyDays: 7,
          fulfillmentType: 'pickup',
        },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          id: 'prod_2',
          title: 'Spinach',
          status: 'active',
          pricePerOz: '0.80',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_sub_2', quantityOz: '5' },
      } as any,
    ]);

    await expect(createCheckoutSession(mockBuyerId, mockPayload)).rejects.toMatchObject({
      status: 400,
      message: 'Cart groups with a subscription must only contain a single item.',
    });

    expect(assertNoActiveSubscription).not.toHaveBeenCalled();
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('should call assertNoActiveSubscription with product details for a single-item subscription group', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: {
          id: mockGroupId,
          isSubscription: true,
          frequencyDays: 7,
          fulfillmentType: 'pickup',
        },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          id: 'prod_kale_1',
          title: 'Kale',
          status: 'active',
          pricePerOz: '1.00',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_sub_1', quantityOz: '10' },
      } as any,
    ]);

    vi.mocked(assertNoActiveSubscription).mockResolvedValueOnce(undefined);
    vi.mocked(userRepository.findById).mockResolvedValueOnce(mockSellerUser as any);

    await createCheckoutSession(mockBuyerId, mockPayload);

    expect(assertNoActiveSubscription).toHaveBeenCalledWith(
      mockBuyerId,
      'prod_kale_1',
      'Kale',
      noopLogger,
    );
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it('should propagate error and not create a session when assertNoActiveSubscription throws', async () => {
    vi.mocked(cartRepository.getCheckoutGroup).mockResolvedValueOnce([
      {
        group: {
          id: mockGroupId,
          isSubscription: true,
          frequencyDays: 7,
          fulfillmentType: 'pickup',
        },
        seller: { id: 'seller_1' },
        buyer: { lat: 40, lng: -73 },
        product: {
          id: 'prod_kale_1',
          title: 'Kale',
          status: 'active',
          pricePerOz: '1.00',
          availableBy: new Date(FAKE_NOW),
        },
        reservation: { id: 'res_sub_1', quantityOz: '10' },
      } as any,
    ]);

    vi.mocked(assertNoActiveSubscription).mockRejectedValueOnce(
      new HTTPException(400, { message: 'You already have an active subscription for Kale.' }),
    );

    await expect(createCheckoutSession(mockBuyerId, mockPayload)).rejects.toMatchObject({
      status: 400,
      message: 'You already have an active subscription for Kale.',
    });

    expect(userRepository.findById).not.toHaveBeenCalled();
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe('StripeService - handleInvoicePaid', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should successfully fulfill a recurring subscription for a valid invoice', async () => {
    const mockInvoice = {
      id: 'in_valid_123',
      amount_paid: 5000, // $50.00
      hosted_invoice_url: 'https://stripe.com/invoice/pdf',
      billing_reason: 'subscription_cycle',
      lines: {
        data: [{ subscription: 'sub_stripe_123' }],
      },
    } as unknown as Stripe.Invoice;

    await handleInvoicePaid(mockInvoice);

    expect(orderRepository.fulfillRecurringSubscription).toHaveBeenCalledWith({
      stripeSubscriptionId: 'sub_stripe_123',
      stripeInvoiceId: 'in_valid_123',
      stripeReceiptUrl: 'https://stripe.com/invoice/pdf',
      totalAmount: 50,
    });
  });

  it('should return early and do nothing if billing_reason is subscription_create', async () => {
    const mockInvoice = {
      billing_reason: 'subscription_create',
      lines: { data: [{ subscription: 'sub_initial' }] },
    } as unknown as Stripe.Invoice;

    await handleInvoicePaid(mockInvoice);

    expect(orderRepository.fulfillRecurringSubscription).not.toHaveBeenCalled();
  });

  it('should return early if subscription ID is missing in lines', async () => {
    const mockInvoice = {
      id: 'in_no_sub',
      billing_reason: 'subscription_cycle',
      lines: { data: [] }, // No lines = no subscription
    } as unknown as Stripe.Invoice;

    await handleInvoicePaid(mockInvoice);

    expect(orderRepository.fulfillRecurringSubscription).not.toHaveBeenCalled();
  });

  it('should log an error but not throw if the repository call fails', async () => {
    const mockLogger = {
      ...noopLogger,
      error: vi.fn(),
    };

    vi.mocked(orderRepository.fulfillRecurringSubscription).mockRejectedValueOnce(
      new Error('DB Timeout'),
    );

    const mockInvoice = {
      id: 'in_fail_123',
      amount_paid: 1000,
      billing_reason: 'subscription_cycle',
      lines: { data: [{ subscription: 'sub_trigger_error' }] },
    } as unknown as Stripe.Invoice;

    await expect(handleInvoicePaid(mockInvoice, mockLogger)).resolves.not.toThrow();

    expect(mockLogger.error).toHaveBeenCalledWith(
      {
        error: 'DB Timeout',
        invoiceId: 'in_fail_123',
      },
      'Failed to fulfill recurring invoice',
    );
  });

  it('should use an empty string for receipt URL if hosted_invoice_url is missing', async () => {
    const mockInvoice = {
      id: 'in_no_url',
      amount_paid: 2000,
      billing_reason: 'subscription_cycle',
      hosted_invoice_url: null,
      lines: { data: [{ subscription: 'sub_123' }] },
    } as unknown as Stripe.Invoice;

    await handleInvoicePaid(mockInvoice);

    expect(orderRepository.fulfillRecurringSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeReceiptUrl: '',
      }),
    );
  });
});

describe('StripeService - findOrderByCharge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should find an order directly via payment_intent ID', async () => {
    const mockCharge = { payment_intent: 'pi_123' } as Stripe.Charge;
    const mockOrder = { id: 'order_abc' };
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValueOnce(mockOrder as any);

    const result = await findOrderByCharge(mockCharge);

    expect(orderRepository.getOrderByStripeId).toHaveBeenCalledWith('pi_123');
    expect(result).toEqual(mockOrder);
  });

  it('should fallback to checkout session lookup if PI lookup fails', async () => {
    const mockCharge = { payment_intent: 'pi_123' } as Stripe.Charge;
    const mockOrder = { id: 'order_from_session' };

    // First attempt (PI) returns null
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValueOnce(null);
    // Stripe session list returns a session
    vi.mocked(mockStripe.checkout.sessions.list).mockResolvedValueOnce({
      data: [{ id: 'cs_456' }],
    } as any);
    // Second attempt (Session ID) returns the order
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValueOnce(mockOrder as any);

    const result = await findOrderByCharge(mockCharge);

    expect(mockStripe.checkout.sessions.list).toHaveBeenCalledWith({ payment_intent: 'pi_123' });
    expect(orderRepository.getOrderByStripeId).toHaveBeenCalledWith('cs_456');
    expect(result).toEqual(mockOrder);
  });

  it('should return null if no order is found through PI or Session', async () => {
    const mockCharge = { payment_intent: 'pi_123' } as Stripe.Charge;
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValue(null);
    vi.mocked(mockStripe.checkout.sessions.list).mockResolvedValueOnce({ data: [] } as any);

    const result = await findOrderByCharge(mockCharge);

    expect(result).toBeNull();
  });
});

describe('StripeService - handleChargeDisputeCreated', () => {
  const mockLog = { ...noopLogger, info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should update order status to disputed when order is found', async () => {
    const mockDispute = { id: 'dp_123', charge: 'ch_123' } as Stripe.Dispute;
    const mockCharge = { id: 'ch_123', payment_intent: 'pi_123' } as Stripe.Charge;
    const mockOrder = { id: 'order_123' };

    vi.mocked(mockStripe.charges.retrieve).mockResolvedValueOnce(mockCharge as any);
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValueOnce(mockOrder as any);

    await handleChargeDisputeCreated(mockDispute, mockLog as any);

    expect(orderRepository.updateOrderStatus).toHaveBeenCalledWith('order_123', 'disputed');
    expect(mockLog.info).toHaveBeenCalled();
  });

  it('should log warning if charge exists but no order is found', async () => {
    const mockDispute = { id: 'dp_123', charge: 'ch_123' } as Stripe.Dispute;
    vi.mocked(mockStripe.charges.retrieve).mockResolvedValueOnce({ id: 'ch_123' } as any);
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValueOnce(null);

    await handleChargeDisputeCreated(mockDispute, mockLog as any);

    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ chargeId: 'ch_123' }),
      expect.stringContaining('could not find corresponding order'),
    );
  });
});

describe('StripeService - handleChargeRefunded', () => {
  const mockLog = { ...noopLogger, info: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    vi.resetAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should cancel order and restock when charge is refunded', async () => {
    const mockCharge = {
      id: 'ch_123',
      payment_intent: 'pi_123',
    } as Stripe.Charge;

    const mockOrder = { id: 'order_123' };

    vi.mocked(mockStripe.charges.retrieve).mockResolvedValueOnce(mockCharge as any);
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValue(mockOrder as any);

    await handleChargeRefunded(mockCharge, mockLog as any);

    expect(orderRepository.updateOrderToCanceled).toHaveBeenCalledWith(
      'order_123',
      'Refunded via Stripe',
    );
  });

  it('should log error if repository call throws', async () => {
    const mockCharge = { id: 'ch_123', payment_intent: 'pi_123' } as Stripe.Charge;
    vi.mocked(orderRepository.getOrderByStripeId).mockResolvedValueOnce({ id: 'order_123' } as any);
    vi.mocked(orderRepository.updateOrderToCanceled).mockRejectedValueOnce(new Error('DB Error'));

    await handleChargeRefunded(mockCharge, mockLog as any);

    expect(mockLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ chargeId: 'ch_123' }),
      'Failed to process charge refunded webhook',
    );
  });
});

describe('StripeService - handleSubscriptionUpdated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    __setStripeClient(mockStripe);
  });

  it('should update subscription quantity in DB', async () => {
    const mockSub = {
      id: 'sub_123',
      items: {
        data: [{ quantity: 5 }],
      },
    } as unknown as Stripe.Subscription;

    await handleSubscriptionUpdated(mockSub);

    expect(subscriptionRepository.updateSubscriptionDataByStripeId).toHaveBeenCalledWith(
      'sub_123',
      { quantityOz: 5 },
    );
  });

  it('should do nothing if quantity is missing', async () => {
    const mockSub = {
      id: 'sub_123',
      items: { data: [] },
    } as unknown as Stripe.Subscription;

    await handleSubscriptionUpdated(mockSub);

    expect(subscriptionRepository.updateSubscriptionDataByStripeId).not.toHaveBeenCalled();
  });
});
