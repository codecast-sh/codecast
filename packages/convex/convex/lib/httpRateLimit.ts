// Rate limiting for HTTP routes that no one has signed in to.
//
// The counter itself is ipRateLimit.bumpWindow; these are the two ways an
// unauthenticated route uses it, and they differ in what they do when the
// limiter itself fails.

import { internal } from "../_generated/api";

/**
 * Rows a key is spread across when every caller of a route shares it (one
 * ingest source, one public repository), so a burst of requests does not
 * queue its writes on one document. See ipRateLimit.takeFromWindow.
 */
export const SHARED_KEY_SHARDS = 8;

/**
 * The caller's address as our own front proxy recorded it: the RIGHTMOST
 * X-Forwarded-For entry, the one the proxy in front of the backend
 * (infra/convex-host/Caddyfile) appends or sets. Anything to its left, and
 * cf-connecting-ip or x-real-ip, the client can write itself (this host is not
 * behind Cloudflare's proxy), so a limit keyed on them is free to dodge.
 */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const last = forwarded?.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return last || "unknown";
}

function tooManyRequests(retryAfterMs: number, extraHeaders: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: "Too many requests" }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(Math.ceil(retryAfterMs / 1000)),
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders,
    },
  });
}

/**
 * Limit by an arbitrary key. Returns a 429 to short-circuit the route, or null.
 *
 * `failClosed` decides the limiter's own bad day. Sign-in style routes fail
 * open, because a limiter blip locking the fleet out is worse than the abuse.
 * Routes where heavy contention on one counter row IS what the flood looks like
 * fail closed instead, and answer 503.
 *
 * `shards` spreads a key that many requests share across that many rows
 * (SHARED_KEY_SHARDS); the limit stays `max` per window.
 */
export async function keyRateLimited(
  ctx: any,
  key: string,
  max: number,
  windowMs: number,
  failClosed = false,
  shards = 1,
): Promise<Response | null> {
  try {
    const res = await ctx.runMutation(internal.ipRateLimit.bump, { key, max, window_ms: windowMs, ...(shards > 1 ? { shards } : {}) });
    if (!res.ok) return tooManyRequests(res.retry_after_ms ?? windowMs, {});
  } catch {
    if (!failClosed) return null;
    return new Response(JSON.stringify({ error: "Temporarily unavailable — please retry." }), {
      status: 503,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": "5",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }
  return null;
}

/** Limit by the caller's IP. Fails open. */
export async function ipRateLimited(
  ctx: any,
  request: Request,
  name: string,
  max: number,
  windowMs: number,
): Promise<Response | null> {
  return await keyRateLimited(ctx, `${name}:${clientIp(request)}`, max, windowMs, false);
}
