import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import type { RouteEnv } from '../app.js';
import { releaseExpiredCarts } from '../services/cart.service.js';
import { clearExpiredInvites } from '../services/invite.service.js';
import { autoCompletePassedOrders } from '../services/order.service.js';

export const cronRoute = new Hono<RouteEnv>();

cronRoute.post('/release-carts', async (c) => {
  const log = c.get('logger').child({
    action: 'releaseExpiredCarts',
  });

  const authHeader = c.req.header('Authorization');
  const expectedSecret = process.env.CRON_SECRET;

  if (!expectedSecret) {
    log.error('System configuration error: CRON_SECRET is missing');
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  const token = authHeader?.replace(/^Bearer\s+/i, '').trim();

  if (token !== expectedSecret) {
    log.warn('Unauthorized cron trigger attempt');
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  const count = await releaseExpiredCarts();

  if (count > 0) {
    log.info({ count }, 'Cron job completed: released expired cart reservations');
  }
  return c.json({ success: true, count }, 200);
});

cronRoute.post('/clear-expired-invites', async (c) => {
  const log = c.get('logger').child({ action: 'clearExpiredInvites' });

  const authHeader = c.req.header('Authorization');
  const expectedSecret = process.env.CRON_SECRET;

  if (!expectedSecret) {
    log.error('System configuration error: CRON_SECRET is missing');
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  const token = authHeader?.replace(/^Bearer\s+/i, '').trim();

  if (token !== expectedSecret) {
    log.warn('Unauthorized cron trigger attempt on expired invites');
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  const count = await clearExpiredInvites();

  if (count > 0) {
    log.info({ count }, 'Cron cleanup completed: purged expired invitations');
  }

  return c.json({ success: true, count }, 200);
});

cronRoute.post('/auto-complete-orders', async (c) => {
  const log = c.get('logger').child({ action: 'autoCompletePassedOrders' });

  const authHeader = c.req.header('Authorization');
  const expectedSecret = process.env.CRON_SECRET;

  if (!expectedSecret) {
    log.error('System configuration error: CRON_SECRET is missing');
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  const token = authHeader?.replace(/^Bearer\s+/i, '').trim();

  if (token !== expectedSecret) {
    log.warn('Unauthorized cron trigger attempt on auto-complete orders');
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  const updatedOrders = await autoCompletePassedOrders();

  if (updatedOrders.length > 0) {
    log.info({ count: updatedOrders.length }, 'Cron job completed: auto-completed passed orders');
  }

  return c.json({ success: true, count: updatedOrders.length }, 200);
});
