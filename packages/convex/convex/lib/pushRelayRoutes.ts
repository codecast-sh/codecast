// The relay side of lib/pushRelay.ts, as it runs on codecast.sh: a self-hosted
// deployment posts its Expo pushes here with a codecast.sh account token, and
// they go on to Expo with this deployment's EXPO_ACCESS_TOKEN. Expo's answer
// comes back unchanged, so the sender keeps its own ticket and receipt
// handling. Nothing a request carries is stored or logged. Kept out of
// http.ts, which may not grow.
import type { HttpRouter } from "convex/server";
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { clientIp, keyRateLimited } from "./httpRateLimit";
import {
  PUSH_RELAY_LIMITS,
  PUSH_RELAY_MAX_BODY_BYTES,
  PUSH_RELAY_RECEIPTS_PATH,
  PUSH_RELAY_SEND_PATH,
  expoPushHeaders,
  parseRelayMessages,
  parseRelayReceiptIds,
} from "./pushRelay";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** The request's JSON body, refused past the size cap before and after reading it. */
async function readBody(request: Request): Promise<{ body: unknown } | Response> {
  if (Number(request.headers.get("content-length") ?? 0) > PUSH_RELAY_MAX_BODY_BYTES) return json(413, { error: "Request too large" });
  const text = await request.text();
  if (new TextEncoder().encode(text).length > PUSH_RELAY_MAX_BODY_BYTES) return json(413, { error: "Request too large" });
  try {
    return { body: JSON.parse(text) };
  } catch {
    return json(400, { error: "Body must be JSON" });
  }
}

/** The account behind the bearer token, or the refusal. A missing or unknown token spends from a per-IP budget. */
async function caller(ctx: any, request: Request): Promise<{ user_id: Id<"users"> } | Response> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const who: { user_id: Id<"users"> } | null = token
    ? await ctx.runQuery(internal.pushReceipts.pushRelayCaller, { api_token: token })
    : null;
  if (who) return who;
  const guard = PUSH_RELAY_LIMITS.unknown_token_per_minute;
  return (
    (await keyRateLimited(ctx, `push-relay-unknown:${clientIp(request)}`, guard.max, guard.window_ms, true)) ??
    json(401, { error: "Missing, unknown, revoked or expired codecast.sh API token" })
  );
}

/** Spends `n` messages from one of the account's windows. Fails closed: a limiter error answers 503. */
async function spend(ctx: any, key: string, n: number, limit: { max: number; window_ms: number }): Promise<Response | null> {
  try {
    const res: { granted: number; retry_after_ms?: number } = await ctx.runMutation(internal.ipRateLimit.take, {
      key,
      n,
      max: limit.max,
      window_ms: limit.window_ms,
    });
    if (res.granted >= n) return null;
    return json(429, { error: "Too many pushes" }, { "Retry-After": String(Math.ceil((res.retry_after_ms ?? limit.window_ms) / 1000)) });
  } catch {
    return json(503, { error: "Temporarily unavailable, retry shortly" }, { "Retry-After": "5" });
  }
}

const expoRequest = (payload: unknown): RequestInit => ({ method: "POST", headers: expoPushHeaders(), body: JSON.stringify(payload) });

/** Expo's answer as it came, or a 502 when Expo could not be reached or answered something else. */
async function forward(send: () => Promise<Response>): Promise<Response> {
  try {
    const res = await send();
    const text = await res.text();
    try {
      JSON.parse(text);
    } catch {
      return json(502, { error: `Expo answered ${res.status} without JSON` });
    }
    return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
  } catch {
    return json(502, { error: "Expo could not be reached" });
  }
}

export const pushRelaySend = httpAction(async (ctx, request) => {
  const who = await caller(ctx, request);
  if (who instanceof Response) return who;
  const read = await readBody(request);
  if (read instanceof Response) return read;
  const parsed = parseRelayMessages(read.body);
  if ("error" in parsed) return json(400, { error: parsed.error });
  const n = parsed.messages.length;
  const limited =
    (await spend(ctx, `push-relay-min:${who.user_id}`, n, PUSH_RELAY_LIMITS.messages_per_minute)) ??
    (await spend(ctx, `push-relay-hour:${who.user_id}`, n, PUSH_RELAY_LIMITS.messages_per_hour));
  if (limited) return limited;
  return await forward(() => fetch("https://exp.host/--/api/v2/push/send", expoRequest(parsed.messages)));
});

export const pushRelayReceipts = httpAction(async (ctx, request) => {
  const who = await caller(ctx, request);
  if (who instanceof Response) return who;
  const limit = PUSH_RELAY_LIMITS.receipt_requests_per_minute;
  const limited = await keyRateLimited(ctx, `push-relay-receipts:${who.user_id}`, limit.max, limit.window_ms, true);
  if (limited) return limited;
  const read = await readBody(request);
  if (read instanceof Response) return read;
  const parsed = parseRelayReceiptIds(read.body);
  if ("error" in parsed) return json(400, { error: parsed.error });
  return await forward(() => fetch("https://exp.host/--/api/v2/push/getReceipts", expoRequest({ ids: parsed.ids })));
});

export function registerPushRelayRoutes(http: HttpRouter): void {
  http.route({ path: PUSH_RELAY_SEND_PATH, method: "POST", handler: pushRelaySend });
  http.route({ path: PUSH_RELAY_RECEIPTS_PATH, method: "POST", handler: pushRelayReceipts });
}
