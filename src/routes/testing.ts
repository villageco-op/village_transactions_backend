import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import type { RouteEnv } from '../app.js';
import {
  generateAuthJsCookieValue,
  getTestLatestInviteCode,
  seedTestClient,
  seedTestInvite,
  seedTestOrder,
  seedTestOrganization,
  seedTestProduce,
  seedTestSubscription,
  seedTestUser,
} from '../services/testing.service.js';
import { getLatestVerificationToken } from '../services/verification.service.js';
import { cookieName, isLocal, isTestingEnvironment } from '../utils.js';

export const testingRoute = new Hono<RouteEnv>();

if (isTestingEnvironment) {
  testingRoute.get('/', async (c) => {
    const { email } = c.req.query();
    const log = c.get('logger').child({ action: 'getLatestMagicToken', email });

    const tokenData = await getLatestVerificationToken(email, log);
    return c.json(tokenData, 200);
  });

  testingRoute.post('/seed-user', async (c) => {
    const log = c.get('logger').child({ action: 'seedTestUser' });
    const body = await c.req.json();

    const newUser = await seedTestUser(body, log);
    return c.json({ success: true, user: newUser }, 201);
  });

  testingRoute.post('/test-login', async (c) => {
    const { email } = await c.req.json();

    if (!email) {
      throw new HTTPException(400, { message: 'Missing target email address' });
    }

    const cookieValue = await generateAuthJsCookieValue(email);

    c.header(
      'Set-Cookie',
      `${cookieName}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax${isLocal ? '' : '; Secure'}`,
    );

    return c.json({ success: true });
  });

  testingRoute.post('/seed-produce', async (c) => {
    const log = c.get('logger').child({ action: 'seedTestProduce' });

    const body = await c.req.json();

    if (!body.email) {
      throw new HTTPException(400, { message: 'Missing seller email address' });
    }

    const newProduce = await seedTestProduce(
      {
        email: body.email,
        produce: body.produce ?? {},
      },
      log,
    );

    return c.json({ success: true, produce: newProduce }, 201);
  });

  testingRoute.post('/seed-organization', async (c) => {
    const log = c.get('logger').child({ action: 'seedTestOrganization' });
    const body = await c.req.json();

    const newOrg = await seedTestOrganization(body, log);
    return c.json({ success: true, organization: newOrg }, 201);
  });

  testingRoute.post('/seed-invite', async (c) => {
    const log = c.get('logger').child({ action: 'seedTestInvite' });
    const body = await c.req.json();

    if (!body.email || !body.orgId) {
      throw new HTTPException(400, { message: 'Missing required fields: email and orgId' });
    }

    const invite = await seedTestInvite(body, log);
    return c.json({ success: true, invite }, 201);
  });

  testingRoute.get('/get-invite-code', async (c) => {
    const { email, orgId } = c.req.query();
    const log = c.get('logger').child({ action: 'getTestLatestInviteCode', email, orgId });

    if (!email || !orgId) {
      throw new HTTPException(400, {
        message: 'Missing required query parameters: email and orgId',
      });
    }

    const inviteData = await getTestLatestInviteCode(email, orgId, log);
    if (!inviteData) {
      throw new HTTPException(404, {
        message: 'No invite code found for the provided email and orgId',
      });
    }
    return c.json({ success: true, invite: inviteData }, 200);
  });

  testingRoute.post('/seed-client', async (c) => {
    const log = c.get('logger').child({ action: 'seedTestClient' });
    const body = await c.req.json();

    if (!body.organizationId || !body.createdById) {
      throw new HTTPException(400, {
        message: 'Missing required fields: organizationId and createdById',
      });
    }

    const client = await seedTestClient(body, log);
    return c.json({ success: true, client }, 201);
  });

  testingRoute.post('/seed-order', async (c) => {
    const log = c.get('logger').child({ action: 'seedTestOrder' });
    const body = await c.req.json();

    if (!body.buyerEmail) {
      throw new HTTPException(400, { message: 'Missing required field: buyerEmail' });
    }

    const order = await seedTestOrder(body, log);
    return c.json({ success: true, order }, 201);
  });

  testingRoute.post('/seed-subscription', async (c) => {
    const log = c.get('logger').child({ action: 'seedTestSubscription' });
    const body = await c.req.json();

    if (!body.buyerEmail || !body.produceId) {
      throw new HTTPException(400, {
        message: 'Missing required fields: buyerEmail and produceId',
      });
    }

    const subscription = await seedTestSubscription(body, log);
    return c.json({ success: true, subscription }, 201);
  });
}
