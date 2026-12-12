import { getRedis, isRedisReady } from './redisClient.js';

const BOT_PATTERNS = [
  ['OAI-SearchBot', /oai-searchbot/i],
  ['ChatGPT-User', /chatgpt-user/i],
  ['GPTBot', /gptbot/i],
  ['PerplexityBot', /perplexitybot/i],
  ['ClaudeBot', /claudebot|anthropic-ai/i],
  ['Googlebot', /googlebot|google-extended|adsbot-google/i],
  ['Bingbot', /bingbot|msnbot/i],
  ['Applebot', /applebot/i],
];

const TTL_SEC = 14 * 86400;
const KEY_PREFIX = process.env.REDIS_PREFIX || 'kp:';

export function detectCrawler(ua = '') {
  const s = String(ua || '');
  for (const [name, re] of BOT_PATTERNS) {
    if (re.test(s)) return name;
  }
  return null;
}

export function crawlMonitorMiddleware() {
  return (req, res, next) => {
    res.on('finish', () => {
      if (!isRedisReady()) return;
      const client = getRedis();
      if (!client) return;
      const ua = String(req.headers['user-agent'] || '').slice(0, 180);
      const bot = detectCrawler(ua);
      const status = res.statusCode || 200;
      if (!bot && status !== 404 && status < 500) return;

      const day = new Date().toISOString().slice(0, 10);
      const p = client.pipeline();
      if (bot) {
        const botKey = `${KEY_PREFIX}seo:bots:${day}`;
        p.hincrby(botKey, bot, 1);
        p.expire(botKey, TTL_SEC);
      }
      if (status === 404 || status >= 500) {
        const errKey = `${KEY_PREFIX}seo:errors`;
        p.lpush(errKey, JSON.stringify({
          at: new Date().toISOString(),
          status,
          method: req.method,
          path: String(req.originalUrl || req.path || '').slice(0, 200),
          bot: bot || undefined,
        }));
        p.ltrim(errKey, 0, 99);
        p.expire(errKey, TTL_SEC);
      }
      p.exec().catch(() => {});
    });
    next();
  };
}

export async function getCrawlStats() {
  if (!isRedisReady()) return { enabled: false, days: {}, recentErrors: [] };
  const client = getRedis();
  if (!client) return { enabled: false, days: {}, recentErrors: [] };

  const days = {};
  const today = new Date();
  for (let i = 0; i < 3; i++) {
    const d = new Date(today.getTime() - i * 86400000).toISOString().slice(0, 10);
    days[d] = await client.hgetall(`${KEY_PREFIX}seo:bots:${d}`).catch(() => ({}));
  }
  const rawErrors = await client.lrange(`${KEY_PREFIX}seo:errors`, 0, 49).catch(() => []);
  const recentErrors = rawErrors.map((x) => {
    try { return JSON.parse(x); } catch { return null; }
  }).filter(Boolean);

  return { enabled: true, days, recentErrors };
}
