import type { Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../config/logger';
import type { AuthRequest } from './auth.middleware';

/**
 * PLAN-26 T-06. Requests are limited in two places:
 *  - before authentication, per client address, counting only requests refused as unauthenticated (401), so
 *    abusive anonymous traffic stays bounded while authenticated users behind one proxy never share a bucket;
 *  - after authentication, per verified actor: the identity the native authority (or the program's introspection)
 *    returned, never a claim read from an unverified token.
 * The EDC's duty-readiness observations (one per clinical action) keep their own per-actor bucket.
 */
export const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
/** The public limit per verified actor, every route but duty readiness. */
export const PUBLIC_RATE_LIMIT = { windowMs: RATE_LIMIT_WINDOW_MS, max: 200 } as const;
export const DUTY_READINESS_PATH = '/api/training/duty-readiness';

/** Requests per 15 minutes from the named setting; unset or empty keeps the default. Invalid refuses startup. */
function rateLimitSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) throw new Error(`${name} must be an integer from 1 to 1000000.`);
  return value;
}
/** Per verified actor (default 200). A synthetic stack may raise it with TRAINING_PUBLIC_RATE_LIMIT. */
export function publicRateLimit(): number {
  return rateLimitSetting('TRAINING_PUBLIC_RATE_LIMIT', PUBLIC_RATE_LIMIT.max);
}
/** Duty-readiness observations per verified actor (default 6000). */
export function dutyReadinessRateLimit(): number {
  return rateLimitSetting('TRAINING_DUTY_READINESS_RATE_LIMIT', 6000);
}
/** Refused authentications per client address (default 200). */
export function unauthenticatedRateLimit(): number {
  return rateLimitSetting('TRAINING_UNAUTHENTICATED_RATE_LIMIT', 200);
}
/** Express `trust proxy`: the number of proxy hops in front of this service whose X-Forwarded-For entry is trusted.
 * The deployed topology has exactly one, the load balancer (default 1); 0 uses the socket address. */
export function trustedProxyHops(): number {
  const raw = process.env['TRAINING_TRUSTED_PROXY_HOPS'];
  if (raw === undefined || raw === '') return 1;
  if (!/^[0-3]$/.test(raw)) throw new Error('TRAINING_TRUSTED_PROXY_HOPS must be an integer from 0 to 3.');
  return Number(raw);
}

/** A refusal is logged by limiter name only, as an operational count; never the address, actor or token. */
function refused(limiter: string) {
  return (_req: Request, res: Response) => {
    logger.warn('Training rate limit refused a request', { limiter });
    res.status(429).json({ success: false, code: 'TRAINING_RATE_LIMITED', message: 'Too many requests. Please retry later.' });
  };
}

/** Before authentication: per client address, counting only requests that end refused as unauthenticated. */
export function unauthenticatedLimiter(): RequestHandler {
  return rateLimit({ windowMs: RATE_LIMIT_WINDOW_MS, limit: unauthenticatedRateLimit(), standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: true, requestWasSuccessful: (_req, res) => res.statusCode !== 401, handler: refused('unauthenticated-address') });
}

/** After authentication: the public and duty-readiness buckets, each keyed on the verified actor. */
export function actorLimiters(): RequestHandler[] {
  const actor = (req: Request): string => {
    const userId = (req as AuthRequest).user?.userId;
    if (!Number.isSafeInteger(userId) || Number(userId) < 1) throw Object.assign(new Error('Authenticated actor required'), { statusCode: 401 });
    return `actor:${userId}`;
  };
  const dutyReadiness = (req: Request) => req.method === 'POST' && req.baseUrl + req.path === DUTY_READINESS_PATH;
  return [
    rateLimit({ windowMs: RATE_LIMIT_WINDOW_MS, limit: publicRateLimit(), standardHeaders: true, legacyHeaders: false,
      keyGenerator: actor, skip: dutyReadiness, handler: refused('actor') }),
    rateLimit({ windowMs: RATE_LIMIT_WINDOW_MS, limit: dutyReadinessRateLimit(), standardHeaders: true, legacyHeaders: false,
      keyGenerator: actor, skip: req => !dutyReadiness(req), handler: refused('actor-duty-readiness') }),
  ];
}
