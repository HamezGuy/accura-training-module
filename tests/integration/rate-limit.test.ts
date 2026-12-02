/**
 * PLAN-26 T-06. Authenticated requests are limited per verified actor after authentication, so users behind one proxy
 * address no longer share a bucket and an unverified token claim cannot choose one. Requests refused as
 * unauthenticated are limited per client address, the address the load balancer appended (`trust proxy` = 1 hop).
 * The EDC's duty-readiness observations keep their own per-actor bucket (EDC defect D-EDC-7).
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { AccuraAuthClient } from '@accura-trial/auth-core';

jest.mock('../../src/config/environment', () => ({ config: { port: 3002, nodeEnv: 'test',
  cors: { origin: 'https://owned-ui.invalid' }, training: { expirationCheckCron: '0 2 * * *' },
  authority: { baseUrl: 'https://authority.invalid', timeoutMs: 100 } } }));
jest.mock('../../src/config/database', () => ({ pool: { query: jest.fn(), end: jest.fn() } }));
jest.mock('../../src/config/migrations', () => ({ runMigrations: jest.fn() }));
jest.mock('../../src/config/logger', () => ({ logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../src/services/training.service', () => ({ expireOverdueRecords: jest.fn() }));
jest.mock('../../src/services/error-reporter.service', () => ({ reportError: jest.fn(), startErrorReporter: jest.fn(), stopErrorReporter: jest.fn() }));
jest.mock('../../src/routes/training.routes', () => {
  /* eslint-disable @typescript-eslint/no-require-imports -- a hoisted jest.mock factory cannot use imports */
  const express = require('express');
  const { authMiddleware } = require('../../src/middleware/auth.middleware');
  const { actorLimiters } = require('../../src/middleware/rate-limit.middleware');
  /* eslint-enable @typescript-eslint/no-require-imports */
  let inner: any;
  // The real authentication middleware, then the real per-actor limiters, as createTrainingRoutes mounts them.
  const rebuild = () => {
    inner = express.Router();
    inner.use(authMiddleware);
    inner.use(...actorLimiters());
    inner.post('/duty-readiness', (_req: any, res: any) => res.json({ success: true }));
    inner.get('/courses', (_req: any, res: any) => res.json({ success: true }));
  };
  rebuild();
  return Object.assign((req: any, res: any, next: any) => inner(req, res, next), { rebuild });
});

import trainingRoutes from '../../src/routes/training.routes';
import { createApp } from '../../src/server';
import { dutyReadinessRateLimit, publicRateLimit, PUBLIC_RATE_LIMIT, trustedProxyHops, unauthenticatedRateLimit } from '../../src/middleware/rate-limit.middleware';

const settings = ['TRAINING_DUTY_READINESS_RATE_LIMIT', 'TRAINING_PUBLIC_RATE_LIMIT', 'TRAINING_UNAUTHENTICATED_RATE_LIMIT', 'TRAINING_TRUSTED_PROXY_HOPS'];
/** A token the native authority accepts for this user, or a forged one claiming the same user that it refuses. */
const bearer = (userId: number, forged = false) => `Bearer ${jwt.sign({ userId, forged }, 'fixture-only')}`;
function app(limits: Record<string, string> = {}) {
  Object.assign(process.env, limits);
  (trainingRoutes as unknown as { rebuild(): void }).rebuild();
  return createApp();
}
const from = (client: string) => ({ 'X-Forwarded-For': client });

describe('training service rate limits', () => {
  beforeEach(() => {
    jest.spyOn(AccuraAuthClient.prototype, 'verify').mockImplementation(async token => {
      const claims = jwt.decode(token) as { userId: number; forged: boolean };
      return (claims.forged ? { httpStatus: 401, success: false, error: { code: 'TOKEN_INVALID' } }
        : { httpStatus: 200, success: true, data: { userId: claims.userId, username: `user-${claims.userId}`, email: '', role: 'coordinator',
          userType: 'user', studyIds: [], organizationIds: [] } }) as Awaited<ReturnType<AccuraAuthClient['verify']>>;
    });
  });
  afterEach(() => { for (const key of settings) delete process.env[key]; jest.restoreAllMocks(); });

  it('gives each verified actor behind one proxy address its own public budget', async () => {
    const api = app({ TRAINING_PUBLIC_RATE_LIMIT: '5' });
    for (let i = 0; i < 5; i++) expect((await request(api).get('/api/training/courses').set(from('203.0.113.7')).set('Authorization', bearer(1))).status).toBe(200);
    const refused = await request(api).get('/api/training/courses').set(from('203.0.113.7')).set('Authorization', bearer(1));
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('TRAINING_RATE_LIMITED');
    expect(refused.headers['ratelimit-reset']).toBeDefined();
    // Same proxy address, another person: a separate budget.
    for (let i = 0; i < 5; i++) expect((await request(api).get('/api/training/courses').set(from('203.0.113.7')).set('Authorization', bearer(2))).status).toBe(200);
  }, 60000);

  it('keeps duty readiness on its own per-actor bucket beside the public one', async () => {
    const api = app({ TRAINING_DUTY_READINESS_RATE_LIMIT: '3', TRAINING_PUBLIC_RATE_LIMIT: '3' });
    for (let i = 0; i < 3; i++) expect((await request(api).post('/api/training/duty-readiness').set('Authorization', bearer(1)).send({})).status).toBe(200);
    expect((await request(api).post('/api/training/duty-readiness').set('Authorization', bearer(1)).send({})).status).toBe(429);
    // The actor's browser budget is untouched, and another clinician's observations still pass.
    expect((await request(api).get('/api/training/courses').set('Authorization', bearer(1))).status).toBe(200);
    expect((await request(api).post('/api/training/duty-readiness').set('Authorization', bearer(2)).send({})).status).toBe(200);
  }, 60000);

  it('bounds refused authentication per load-balancer address and never charges the claimed actor', async () => {
    const api = app({ TRAINING_UNAUTHENTICATED_RATE_LIMIT: '4', TRAINING_PUBLIC_RATE_LIMIT: '6' });
    // Authenticated requests from the address are not counted against its unauthenticated bucket.
    for (let i = 0; i < 6; i++) expect((await request(api).get('/api/training/courses').set(from('198.51.100.9')).set('Authorization', bearer(1))).status).toBe(200);
    // A client that prefixes its own X-Forwarded-For entry is still keyed on the address the load balancer appended.
    const spoofed = { 'X-Forwarded-For': '192.0.2.1, 198.51.100.9' };
    for (let i = 0; i < 4; i++) expect((await request(api).get('/api/training/courses').set(spoofed).set('Authorization', bearer(7, true))).status).toBe(401);
    expect((await request(api).get('/api/training/courses').set(from('198.51.100.9')).set('Authorization', bearer(7, true))).status).toBe(429);
    expect((await request(api).get('/api/training/courses').set(from('198.51.100.9'))).status).toBe(429);
    // Forged tokens claiming actor 7 spent nothing of actor 7's budget; another address is unaffected.
    for (let i = 0; i < 6; i++) expect((await request(api).get('/api/training/courses').set(from('203.0.113.50')).set('Authorization', bearer(7))).status).toBe(200);
    expect((await request(api).get('/api/training/courses').set(from('203.0.113.50')).set('Authorization', bearer(7))).status).toBe(429);
  }, 60000);

  it('validates every limit and the trusted proxy hop count, refusing startup on an invalid value', () => {
    expect([publicRateLimit(), dutyReadinessRateLimit(), unauthenticatedRateLimit(), trustedProxyHops()]).toEqual([PUBLIC_RATE_LIMIT.max, 6000, 200, 1]);
    process.env['TRAINING_PUBLIC_RATE_LIMIT'] = '';
    expect(publicRateLimit()).toBe(200);
    for (const [key, invalid] of [['TRAINING_PUBLIC_RATE_LIMIT', '0'], ['TRAINING_PUBLIC_RATE_LIMIT', '1.5'], ['TRAINING_DUTY_READINESS_RATE_LIMIT', 'many'],
      ['TRAINING_UNAUTHENTICATED_RATE_LIMIT', '1000001'], ['TRAINING_TRUSTED_PROXY_HOPS', 'true'], ['TRAINING_TRUSTED_PROXY_HOPS', '4']]) {
      process.env[key] = invalid;
      expect(() => createApp()).toThrow(key);
      delete process.env[key];
    }
    process.env['TRAINING_TRUSTED_PROXY_HOPS'] = '0';
    expect(createApp().get('trust proxy')).toBe(0);
  });
});
