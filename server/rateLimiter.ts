import type { NextFunction, Request, Response } from 'express';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
}

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  label?: string;
  keyPrefix?: string;
  maxTrackedKeys?: number;
  keyGenerator?: (req: Request) => string;
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function createRateLimiter(options: RateLimiterOptions) {
  const windowMs = Math.max(1000, options.windowMs);
  const maxRequests = Math.max(1, options.maxRequests);
  const maxTrackedKeys = options.maxTrackedKeys ?? 5000;
  const label = options.label || 'requests';
  const keyPrefix = options.keyPrefix || 'rl';
  const buckets = new Map<string, number[]>();

  const pruneStale = (now: number) => {
    const cutoff = now - windowMs;
    for (const [k, stamps] of buckets.entries()) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        buckets.delete(k);
      } else {
        buckets.set(k, fresh);
      }
    }
  };

  const check = (rawKey: string, now = Date.now()): RateLimitResult => {
    const key = `${keyPrefix}:${rawKey}`;
    if (buckets.size > maxTrackedKeys) {
      pruneStale(now);
      if (buckets.size > maxTrackedKeys) {
        const firstKey = buckets.keys().next().value;
        if (firstKey) buckets.delete(firstKey);
      }
    }

    const cutoff = now - windowMs;
    const existing = (buckets.get(key) ?? []).filter((t) => t > cutoff);

    if (existing.length >= maxRequests) {
      const oldest = existing[0] ?? now;
      const resetAt = oldest + windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
      buckets.set(key, existing);
      return {
        allowed: false,
        limit: maxRequests,
        remaining: 0,
        resetAt,
        retryAfterSeconds,
      };
    }

    existing.push(now);
    buckets.set(key, existing);
    const oldest = existing[0] ?? now;
    return {
      allowed: true,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - existing.length),
      resetAt: oldest + windowMs,
      retryAfterSeconds: 0,
    };
  };

  const middleware = () => {
    return (req: Request, res: Response, next: NextFunction): void => {
      const rawKey = options.keyGenerator ? options.keyGenerator(req) : getClientIp(req);
      const result = check(rawKey);
      res.setHeader('X-RateLimit-Limit', String(result.limit));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));

      if (!result.allowed) {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
        res.status(429).json({
          error: `Too many ${label}. Please retry in ${result.retryAfterSeconds}s.`,
          code: 'RATE_LIMITED',
          retryAfterSeconds: result.retryAfterSeconds,
        });
        return;
      }
      next();
    };
  };

  const reset = () => buckets.clear();

  return { check, middleware, reset };
}
