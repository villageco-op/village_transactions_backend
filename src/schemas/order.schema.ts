import { z } from '@hono/zod-openapi';
import { createSelectSchema } from 'drizzle-zod';

import { buyerReportEnum, orders, sellerReportEnum } from '../db/schema.js';

import {
  ImageUrlSchema,
  IsoDateTimeSchema,
  OrderStatusSchema,
  PaginationQuerySchema,
  ProduceStatusSchema,
  ResourceIdSchema,
  ReviewSchema,
  UserBasicInfoSchema,
} from './common.schema.js';
import { createPaginatedResponseSchema } from './util/pagination.js';

export const CancelOrderParamsSchema = z.object({
  id: ResourceIdSchema,
});

export const CancelOrderBodySchema = z
  .object({
    reason: z.string().min(1).openapi({
      example: 'Changed my mind',
      description: 'The reason for canceling the order',
    }),
  })
  .openapi('CancelOrderPayload');

export const RescheduleOrderParamsSchema = z.object({
  id: ResourceIdSchema,
});

export const RescheduleOrderBodySchema = z
  .object({
    newTime: IsoDateTimeSchema,
  })
  .openapi('RescheduleOrderPayload');

export const ReportOrderStatusBodySchema = z
  .object({
    report: z.enum([...buyerReportEnum.enumValues, ...sellerReportEnum.enumValues]),
  })
  .openapi('ReportOrderStatusPayload');

const StatusFilterSchema = z
  .preprocess((val) => {
    if (val === undefined || val === null || val === '') {
      return undefined;
    }
    if (Array.isArray(val)) {
      return val
        .flatMap((v) => String(v).split(','))
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (typeof val === 'string') {
      return val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return val;
  }, z.array(OrderStatusSchema).min(1).optional())
  .openapi({
    description:
      'Optional order status or comma-separated / repeated statuses (e.g., "pending,paid")',
    example: ['pending', 'paid'],
  });

export const GetOrdersQuerySchema = z
  .object({
    role: z.enum(['buyer', 'seller']).openapi({
      description: 'The perspective from which to fetch orders',
      example: 'buyer',
    }),
    status: StatusFilterSchema,
    timeframe: z.string().optional().openapi({
      description: 'Optional timeframe filter (e.g., "7d", "30d", or ISO range)',
      example: 'recent',
    }),
    productId: ResourceIdSchema.optional().openapi({
      description: 'Include only orders with order items for this product.',
    }),
  })
  .extend(PaginationQuerySchema.shape)
  .openapi('GetOrdersQuery');

export const OrderListItemProduceSchema = z
  .object({
    id: ResourceIdSchema,
    title: z.string(),
    distance: z.number().nullable().optional(),
    type: z.string().nullable().optional(),
    images: z.array(ImageUrlSchema).nullable().optional(),
  })
  .openapi('OrderListItemProduce');

export const OrderSchema = createSelectSchema(orders)
  .omit({ stripeSessionId: true })
  .openapi('Order');

export const OrderListItemSchema = z
  .object({
    id: ResourceIdSchema,
    productId: ResourceIdSchema,
    quantityOz: z.string(),
    pricePerOz: z.string(),
    product: OrderListItemProduceSchema,
  })
  .openapi('OrderListItem');

export const OrderSummarySchema = OrderSchema.extend({
  buyer: UserBasicInfoSchema.nullable().openapi('UserBasicInfo'),
  seller: UserBasicInfoSchema.nullable().openapi('UserBasicInfo'),
  counterparty: UserBasicInfoSchema.nullable().optional().openapi('UserBasicInfo'),
  items: z.array(OrderListItemSchema.openapi('OrderListItem')),
}).openapi('OrderSummary');

export const OrdersListResponseSchema = createPaginatedResponseSchema(
  OrderSummarySchema,
  'OrdersListResponse',
);

export const GetOrderParamsSchema = z
  .object({
    id: ResourceIdSchema,
  })
  .openapi('GetOrderParams');

export const OrderItemDetailSchema = z
  .object({
    id: ResourceIdSchema,
    productId: ResourceIdSchema,
    productName: z.string(),
    maxOrderQuantityOz: z.string().nullable(),
    isProduceSubscribable: z.boolean().nullable(),
    produceStatus: ProduceStatusSchema.nullable(),
    produceTotalOzInventory: z.string(),
    produceAvailableBy: z.date(),
    produceSeasonStart: z.date(),
    produceSeasonEnd: z.date(),
    quantityOz: z.string(),
    pricePerOz: z.string(),
    images: z.array(ImageUrlSchema).nullable(),
  })
  .openapi('OrderItemDetails');

export const OrderDetailResponseSchema = OrderSchema.extend({
  buyer: UserBasicInfoSchema.nullable().openapi('UserBasicInfo'),
  seller: UserBasicInfoSchema.nullable().openapi('UserBasicInfo'),
  items: z.array(OrderItemDetailSchema.openapi('OrderItemDetails')),
  review: ReviewSchema.nullable().openapi('Review'),
}).openapi('OrderDetailResponse');

export type GetOrderParams = z.infer<typeof GetOrderParamsSchema>;
export type OrderDetailResponse = z.infer<typeof OrderDetailResponseSchema>;

export type GetOrdersQuery = z.infer<typeof GetOrdersQuerySchema>;
export type Order = z.infer<typeof OrderSchema>;
export type CancelOrderParams = z.infer<typeof CancelOrderParamsSchema>;
export type CancelOrderBody = z.infer<typeof CancelOrderBodySchema>;
export type RescheduleOrderParams = z.infer<typeof RescheduleOrderParamsSchema>;
export type RescheduleOrderBody = z.infer<typeof RescheduleOrderBodySchema>;
