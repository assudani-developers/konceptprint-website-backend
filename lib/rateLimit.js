import { createSmartRateLimiter } from './infra/redisClient.js';

export function rateLimit({ windowMs = 60e3, max = 30, tier = 'general', banAfterHits = 0, banSeconds = 900 } = {}) {
  return createSmartRateLimiter({ tier, windowMs, max, banAfterHits, banSeconds });
}
