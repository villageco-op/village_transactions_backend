import { verifyAuth } from '@hono/auth-js';
import { OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';

import type { RouteEnv } from '../app.js';
import { TAGS } from '../constants/tags.js';
import { ErrorResponseSchema, SuccessResponseSchema } from '../schemas/common.schema.js';
import {
  CancelOrderBodySchema,
  CancelOrderParamsSchema,
  GetOrderParamsSchema,
  GetOrdersQuerySchema,
  OrderDetailResponseSchema,
  OrdersListResponseSchema,
  ReportOrderStatusBodySchema,
  RescheduleOrderBodySchema,
  RescheduleOrderParamsSchema,
} from '../schemas/order.schema.js';
import { getPaginationParams } from '../schemas/util/pagination.js';
import { emailService } from '../services/email.service.js';
import {
  cancelOrder,
  disputeOrder,
  getOrderDetails,
  getOrders,
  reportOrderStatus,
  rescheduleOrder,
} from '../services/order.service.js';
import { getCurrentUser } from '../services/user.service.js';

export const ordersRoute = new OpenAPIHono<RouteEnv>();

ordersRoute.openapi(
  createRoute({
    method: 'get',
    path: '/{id}',
    operationId: 'getOrderById',
    description:
      'Get detailed information for a specific order by ID. Accessible only by the buyer or seller associated with the order.',
    tags: [TAGS.ORDERS],
    middleware: [verifyAuth()],
    request: {
      params: GetOrderParamsSchema,
    },
    responses: {
      200: {
        description: 'Order details successfully retrieved',
        content: { 'application/json': { schema: OrderDetailResponseSchema } },
      },
      401: {
        description: 'Unauthorized - User not logged in',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not Found - Order does not exist or user lacks permission to view it',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  }),
  async (c) => {
    const authUser = c.get('authUser');
    const userId = authUser?.session?.user?.id;

    if (!userId) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    const { id: orderId } = c.req.valid('param');

    const log = c.get('logger').child({
      orderId,
      action: 'getOrderById',
    });

    const orderDetails = await getOrderDetails(orderId, userId, log);

    return c.json(orderDetails, 200);
  },
);

ordersRoute.openapi(
  createRoute({
    method: 'get',
    path: '/',
    operationId: 'getOrders',
    description: 'Get historical or active orders.',
    tags: [TAGS.ORDERS],
    middleware: [verifyAuth()],
    request: {
      query: GetOrdersQuerySchema,
    },
    responses: {
      200: {
        description: 'Orders list',
        content: { 'application/json': { schema: OrdersListResponseSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  }),
  async (c) => {
    const authUser = c.get('authUser');
    const userId = authUser?.session?.user?.id;

    if (!userId) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    const { role, status, productId, timeframe, page, limit } = c.req.valid('query');

    const { offset } = getPaginationParams(page, limit);

    const log = c.get('logger').child({
      action: 'getOrders',
    });

    log.debug({ role, status, productId, timeframe, page }, 'Fetching paginated orders');

    const paginatedOrders = await getOrders(
      userId,
      role,
      status,
      timeframe,
      productId,
      page,
      limit,
      offset,
      log,
    );

    return c.json(paginatedOrders, 200);
  },
);

ordersRoute.openapi(
  createRoute({
    method: 'put',
    path: '/{id}/schedule',
    operationId: 'rescheduleOrder',
    description: 'Request a change to pickup/delivery time.',
    tags: [TAGS.ORDERS],
    middleware: [verifyAuth()],
    request: {
      params: RescheduleOrderParamsSchema,
      body: {
        content: { 'application/json': { schema: RescheduleOrderBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Order successfully rescheduled',
        content: { 'application/json': { schema: SuccessResponseSchema } },
      },
      400: {
        description: 'Bad Request',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      401: {
        description: 'Unauthorized - User not logged in',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not Found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  }),
  async (c) => {
    const authUser = c.get('authUser');
    const userId = authUser?.session?.user?.id;

    if (!userId) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    const { id: orderId } = c.req.valid('param');
    const { newTime } = c.req.valid('json');

    const log = c.get('logger').child({
      orderId,
      action: 'rescheduleOrder',
    });

    await rescheduleOrder(orderId, newTime, userId, log);

    return c.json({ success: true }, 200);
  },
);

ordersRoute.openapi(
  createRoute({
    method: 'put',
    path: '/{id}/cancel',
    operationId: 'cancelOrder',
    description: 'Cancel a one-time order.',
    tags: [TAGS.ORDERS],
    middleware: [verifyAuth()],
    request: {
      params: CancelOrderParamsSchema,
      body: {
        content: {
          'application/json': { schema: CancelOrderBodySchema },
        },
      },
    },
    responses: {
      200: {
        description: 'Order successfully canceled',
        content: {
          'application/json': { schema: SuccessResponseSchema },
        },
      },
      400: {
        description: 'Bad Request - e.g., Refund failed or invalid session',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      401: {
        description: 'Unauthorized - User not logged in',
        content: {
          'application/json': { schema: ErrorResponseSchema },
        },
      },
    },
  }),
  async (c) => {
    const authUser = c.get('authUser');
    const userId = authUser?.session?.user?.id;

    if (!userId) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    const { id: orderId } = c.req.valid('param');
    const { reason } = c.req.valid('json');

    const log = c.get('logger').child({
      orderId,
      action: 'cancelOrder',
    });

    log.info({ reason }, 'Processing order cancellation request');

    await cancelOrder(orderId, reason, userId, log);

    return c.json({ success: true }, 200);
  },
);

ordersRoute.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/report',
    operationId: 'reportOrderStatus',
    description: 'Report order completion or non-receipt status as buyer or seller.',
    tags: [TAGS.ORDERS],
    middleware: [verifyAuth()],
    request: {
      params: GetOrderParamsSchema,
      body: {
        content: {
          'application/json': {
            schema: ReportOrderStatusBodySchema,
          },
        },
      },
    },
    responses: {
      200: {
        description: 'Order status successfully reported',
        content: { 'application/json': { schema: SuccessResponseSchema } },
      },
      400: {
        description: 'Bad Request',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not Found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  }),
  async (c) => {
    const authUser = c.get('authUser');
    const userId = authUser?.session?.user?.id;

    if (!userId) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    const { id: orderId } = c.req.valid('param');
    const { report } = c.req.valid('json');

    const updatedOrder = await reportOrderStatus(orderId, userId, { report });

    return c.json({ success: true, data: updatedOrder }, 200);
  },
);

ordersRoute.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/dispute',
    operationId: 'disputeOrder',
    description: 'Dispute an order within the 48-hour window as buyer or seller.',
    tags: [TAGS.ORDERS],
    middleware: [verifyAuth()],
    request: {
      params: GetOrderParamsSchema,
    },
    responses: {
      200: {
        description: 'Order successfully marked as disputed',
        content: { 'application/json': { schema: SuccessResponseSchema } },
      },
      400: {
        description: 'Bad Request',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not Found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  }),
  async (c) => {
    const authUser = c.get('authUser');
    const userId = authUser?.session?.user?.id;

    if (!userId) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    const { id: orderId } = c.req.valid('param');

    const log = c.get('logger').child({ orderId, action: 'disputeOrder' });

    const updatedOrder = await disputeOrder(orderId, userId);

    const user = await getCurrentUser(userId);

    await emailService.sendDisputeNotification(orderId, userId, user.email!, log);

    return c.json({ success: true, data: updatedOrder }, 200);
  },
);
