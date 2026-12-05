import type { AdapterAccount } from '@auth/core/adapters';
import {
  pgTable,
  text,
  customType,
  timestamp,
  numeric,
  boolean,
  date,
  integer,
  jsonb,
  pgEnum,
  uuid,
  varchar,
  unique,
  time,
  primaryKey,
  doublePrecision,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const produceStatusEnum = pgEnum('produce_status', ['active', 'paused', 'deleted']);
export const produceTypeEnum = pgEnum('produce_type', [
  'leafy_greens',
  'root_vegetables',
  'produce_vegetables',
  'fruit',
  'fresh_herbs',
  'mushrooms',
  'nuts_seeds_grains',
  'farm_pantry',
]);
export const paymentMethodEnum = pgEnum('payment_method', ['card', 'snap']);
export const fulfillmentTypeEnum = pgEnum('fulfillment_type', ['pickup', 'delivery']);
export const orderStatusEnum = pgEnum('order_status', [
  'pending',
  'paid',
  'completed',
  'refund_pending',
  'disputed',
  'canceled',
]);
export const buyerReportEnum = pgEnum('buyer_report', ['received', 'not_received']);
export const sellerReportEnum = pgEnum('seller_report', ['fulfilled']);
export const subscriptionStatusEnum = pgEnum('subscription_status', [
  'active',
  'paused',
  'canceled',
]);
export const orgTypeEnum = pgEnum('org_type', ['pantry', 'restaurant']);
export const orgRoleEnum = pgEnum('org_role', ['admin', 'member']);
export const orgInviteStatusEnum = pgEnum('org_invite_status', ['pending', 'accepted', 'expired']);

const geography = customType<{ data: string }>({
  dataType() {
    return 'geography';
  },
});

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().defaultRandom(),
  type: orgTypeEnum('type').notNull(),
  name: text('name').notNull(),
  subdomain: text('subdomain').notNull().unique(),
  email: text('email').unique(),
  website: text('website'),
  phone: text('phone'),
  image: text('image'),

  address: text('address'),
  city: text('city'),
  state: text('state'),
  country: text('country'),
  zip: text('zip'),
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  location: geography('location'),

  maxReferrals: integer('max_referrals'),

  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  name: text('name'),
  email: text('email').unique(),
  emailVerified: timestamp('email_verified'),
  image: text('image'),
  organizationId: uuid('organization_id'),
  orgRole: orgRoleEnum('org_role'),

  aboutMe: text('about_me'),
  specialties: jsonb('specialties').$type<string[]>().default([]),
  goal: numeric('goal', { precision: 10, scale: 2 }),

  address: text('address'),
  city: text('city'),
  state: text('state'),
  country: text('country'),
  zip: text('zip'),
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  location: geography('location'),
  deliveryRangeMiles: numeric('delivery_range_miles').default('0'),

  stripeAccountId: text('stripe_account_id').unique(),
  stripeOnboardingComplete: boolean('stripe_onboarding_complete').default(false),

  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const accounts = pgTable(
  'account',
  {
    userId: text('userId')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').$type<AdapterAccount['type']>().notNull(),
    provider: text('provider').notNull(),
    providerAccountId: text('providerAccountId').notNull(),
    refresh_token: text('refresh_token'),
    access_token: text('access_token'),
    expires_at: integer('expires_at'),
    token_type: text('token_type'),
    scope: text('scope'),
    id_token: text('id_token'),
    session_state: text('session_state'),
  },
  (account) => [primaryKey({ columns: [account.provider, account.providerAccountId] })],
);

export const sessions = pgTable('session', {
  sessionToken: text('sessionToken').notNull().primaryKey(),
  userId: text('userId')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expires: timestamp('expires', { mode: 'date' }).notNull(),
});

export const verificationTokens = pgTable(
  'verificationToken',
  {
    identifier: text('identifier').notNull(),
    token: text('token').notNull(),
    expires: timestamp('expires', { mode: 'date' }).notNull(),
  },
  (vt) => [primaryKey({ columns: [vt.identifier, vt.token] })],
);

export const fcmTokens = pgTable('fcm_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  token: text('token').unique().notNull(),
  platform: text('platform').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
});

export const invites = pgTable(
  'invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    orgId: uuid('org_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    code: varchar('code', { length: 255 }),
    role: orgRoleEnum().notNull(),
    status: orgInviteStatusEnum().default('pending').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [unique().on(t.email, t.orgId)],
);

export const scheduleRules = pgTable(
  'schedule_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sellerId: text('seller_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    dayOfWeek: varchar('day_of_week', { length: 10 }).notNull(),
    type: fulfillmentTypeEnum('type').default('pickup'),
    startTime: time('start_time').notNull(),
    endTime: time('end_time').notNull(),
  },
  (t) => [unique().on(t.sellerId, t.dayOfWeek, t.startTime, t.endTime)],
);

export const produce = pgTable('produce', {
  id: uuid('id').primaryKey().defaultRandom(),
  sellerId: text('seller_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description'),
  produceType: produceTypeEnum('produce_type'),
  pricePerOz: numeric('price_per_oz', { precision: 10, scale: 2 }).notNull(),
  totalOzInventory: numeric('total_oz_inventory', { precision: 10, scale: 2 }).notNull(),
  maxOrderQuantityOz: numeric('max_order_quantity_oz', { precision: 10, scale: 2 }),
  availableBy: timestamp('available_by').defaultNow().notNull(),
  harvestFrequencyDays: integer('harvest_frequency_days').notNull(),
  seasonStart: date('season_start').notNull(),
  seasonEnd: date('season_end').notNull(),
  images: jsonb('images').$type<string[]>().default([]),
  isSubscribable: boolean('is_subscribable').default(false),
  status: produceStatusEnum('status').default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const cartReservations = pgTable(
  'cart_reservations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => cartGroups.id, { onDelete: 'cascade' }),
    buyerId: text('buyer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => produce.id, { onDelete: 'cascade' }),
    quantityOz: numeric('quantity_oz', { precision: 10, scale: 2 }).notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    uniqueIndex('cart_reservations_group_product_idx').on(table.groupId, table.productId),
  ],
);

export const cartGroups = pgTable('cart_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  buyerId: text('buyer_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  sellerId: text('seller_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  isSubscription: boolean('is_subscription').default(false).notNull(),
  frequencyDays: integer('frequency_days').default(0).notNull(),
  fulfillmentType: text('fulfillment_type').default('pickup').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const orders = pgTable('orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  buyerId: text('buyer_id')
    .notNull()
    .references(() => users.id),
  sellerId: text('seller_id')
    .notNull()
    .references(() => users.id),
  stripeSessionId: text('stripe_session_id').unique(),
  stripeReceiptUrl: text('stripe_receipt_url'),
  stripeInvoiceId: text('stripe_invoice_id').unique(),
  paymentMethod: paymentMethodEnum('payment_method').notNull(),
  fulfillmentType: fulfillmentTypeEnum('fulfillment_type').notNull(),
  scheduledTime: timestamp('scheduled_time').notNull(),
  status: orderStatusEnum('status').notNull().default('pending'),
  cancelReason: text('cancel_reason'),
  totalAmount: numeric('total_amount', { precision: 10, scale: 2 }).notNull(),
  buyerReport: buyerReportEnum('buyer_report'),
  buyerReportedAt: timestamp('buyer_reported_at', { withTimezone: true }),
  sellerReport: sellerReportEnum('seller_report'),
  sellerReportedAt: timestamp('seller_reported_at', { withTimezone: true }),
  statusUpdatedAt: timestamp('status_updated_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const orderItems = pgTable('order_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id, { onDelete: 'cascade' }),
  productId: uuid('product_id')
    .notNull()
    .references(() => produce.id),
  quantityOz: numeric('quantity_oz', { precision: 10, scale: 2 }).notNull(),
  pricePerOz: numeric('price_per_oz', { precision: 10, scale: 2 }).notNull(),
});

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  buyerId: text('buyer_id')
    .notNull()
    .references(() => users.id),
  productId: uuid('product_id')
    .notNull()
    .references(() => produce.id),
  stripeSubscriptionId: text('stripe_subscription_id'),
  quantityOz: numeric('quantity_oz', { precision: 10, scale: 2 }).notNull(),
  status: subscriptionStatusEnum('status').notNull().default('active'),
  fulfillmentType: fulfillmentTypeEnum('fulfillment_type').notNull(),
  nextDeliveryDate: timestamp('next_delivery_date'),
  cancelReason: text('cancel_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const reviews = pgTable(
  'reviews',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    buyerId: text('buyer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sellerId: text('seller_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    rating: integer('rating').notNull(),
    comment: text('comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (t) => [unique().on(t.buyerId, t.orderId)],
);

export const clients = pgTable('clients', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  email: text('email'),
  phone: text('phone'),
  address: text('address'),
  city: text('city'),
  state: text('state'),
  country: text('country'),
  zip: text('zip'),
  active: boolean('active').default(true).notNull(),
  organizationId: uuid('organization_id')
    .references(() => organizations.id, { onDelete: 'cascade' })
    .notNull(),
  createdById: text('created_by_id')
    .references(() => users.id, { onDelete: 'set null' })
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const referrals = pgTable('referrals', {
  id: uuid('id').primaryKey().defaultRandom(),
  referrerId: uuid('referrer_id')
    .references(() => clients.id, { onDelete: 'cascade' })
    .notNull(),
  referredId: uuid('referred_id').references(() => clients.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
