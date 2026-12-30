import type { RequestHandler } from 'express';
import { ApiError } from '../errors.ts';

interface RateLimitOptions {
  windowMs: number;
  max: number;
  message?: string;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const MAX_BUCKETS = 10_000;

export const createRateLimit = ({
  windowMs,
  max,
  message = 'Too many requests; try again later',
}: RateLimitOptions): RequestHandler => {
  const buckets = new Map<string, Bucket>();
  let lastPrune = Date.now();

  const pruneExpired = (now: number): void => {
    lastPrune = now;
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  };

  return (req, res, next) => {
    const now = Date.now();
    if (now - lastPrune >= windowMs) pruneExpired(now);

    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (buckets.size >= MAX_BUCKETS) {
        pruneExpired(now);
        while (buckets.size >= MAX_BUCKETS) {
          const oldest = buckets.keys().next().value;
          if (oldest === undefined) break;
          buckets.delete(oldest);
        }
      }
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.set('RateLimit-Limit', String(max));
    res.set('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    res.set('RateLimit-Reset', String(retryAfterSeconds));

    if (bucket.count > max) {
      res.set('Retry-After', String(retryAfterSeconds));
      next(new ApiError(429, message));
      return;
    }
    next();
  };
};
