import { verifyAuth } from '@hono/auth-js';
import { OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';

import type { RouteEnv } from '../app.js';
import { TAGS } from '../constants/tags.js';
import { ErrorResponseSchema, SuccessWithEntitySchema } from '../schemas/common.schema.js';
import { CreateReviewSchema } from '../schemas/review.schema.js';
import { createReview } from '../services/review.service.js';

export const reviewsRoute = new OpenAPIHono<RouteEnv>();

reviewsRoute.openapi(
  createRoute({
    method: 'post',
    path: '/',
    operationId: 'createReview',
    description: 'Leave a star rating and optional comment for a completed order.',
    tags: [TAGS.REVIEWS],
    middleware: [verifyAuth()],
    request: {
      body: {
        content: {
          'application/json': {
            schema: CreateReviewSchema,
          },
        },
      },
    },
    responses: {
      201: {
        description: 'Review successfully created',
        content: {
          'application/json': {
            schema: SuccessWithEntitySchema,
          },
        },
      },
      400: {
        description: 'Bad Request (e.g., review already exists)',
        content: { 'application/json': { schema: ErrorResponseSchema } },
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

    const body = c.req.valid('json');

    const log = c.get('logger').child({
      orderId: body.orderId,
      sellerId: body.sellerId,
      action: 'createReview',
    });

    const review = await createReview(userId, body, log);

    log.info({ reviewId: review.id, rating: body.rating }, 'Review successfully created');
    return c.json({ success: true, entityId: review.id }, 201);
  },
);
