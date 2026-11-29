import { query, queryOne } from "../db";
import { tooMany } from "../errors";

/**
 * Fixed-window rate limiter backed by Postgres (works across serverless instances).
 * Throws AppError(429) when exceeded.
 */
let warned = false;

/**
 * Test environments may scale limits up (e2e signs up many accounts from one IP). The scale is honoured only in
 * development/test, or on an explicit test deployment (NEXUS_ALLOW_MOCK=1 — the same flag the mock model needs), and
 * never on a Vercel production deployment, so a stray variable cannot weaken login or sign-up protection in production.
 */
export function rateLimitScale(env: NodeJS.ProcessEnv = process.env): number {
  const requested = Math.max(1, Number(env.NEXUS_RATE_LIMIT_SCALE ?? 1) || 1);
  if (requested === 1) return 1;
  const testRuntime = env.NODE_ENV !== "production" || (env.NEXUS_ALLOW_MOCK === "1" && env.VERCEL_ENV !== "production");
  if (testRuntime) return requested;
  if (!warned) { warned = true; console.warn("[rate-limit] NEXUS_RATE_LIMIT_SCALE is ignored in production"); }
  return 1;
}

export async function rateLimit(key: string, limit: number, windowSeconds: number): Promise<void> {
  limit = limit * rateLimitScale();
  const row = await queryOne<{ count: number }>(
    `INSERT INTO rate_limits(key, window_start, count)
     VALUES ($1, to_timestamp(floor(extract(epoch from now()) / $2) * $2), 1)
     ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
     RETURNING count`,
    [key, windowSeconds],
  );
  if ((row?.count ?? 0) > limit) throw tooMany();
}

export async function pruneRateLimits(): Promise<void> {
  await query(`DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'`);
}
