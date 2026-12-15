// The relay side of lib/pushRelay.ts, as it runs on codecast.sh: a self-hosted
// deployment posts Expo pushes and Live Activity APNs requests here with a
// codecast.sh account token. Expo answers come back unchanged, so the sender
// keeps its own ticket and receipt handling. Accepted ticket ids are stored by
// owner for receipt authorization. Live Activities go only to the official
// app's production liveactivity topic. Kept out of http.ts, which may not grow.
import type { HttpRouter } from "convex/server";
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { clientIp, keyRateLimited } from "./httpRateLimit";
import { APNS_LIVE_ACTIVITY_TOPIC, sendApns, type ApnsSendResult } from "../apns";
import { sha256Hex } from "./hash";
import {
  LIVE_ACTIVITY_RELAY_LIMITS,
  LIVE_ACTIVITY_RELAY_MAX_BODY_BYTES,
  PUSH_RELAY_LIMITS,
  PUSH_RELAY_LIVE_ACTIVITY_PATH,
  PUSH_RELAY_MAX_BODY_BYTES,
  PUSH_RELAY_RECEIPTS_PATH,
  PUSH_RELAY_SEND_PATH,
  expoPushHeaders,
  parseRelayLiveActivity,
  parseRelayMessages,
  parseRelayReceiptIds,
  stampRelayLiveActivity,
  stampRelayMessages,
} from "./pushRelay";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** The request's JSON body, read only through the byte cap and cancelled on overflow. */
async function readBody(request: Request, maxBytes = PUSH_RELAY_MAX_BODY_BYTES): Promise<{ body: unknown } | Response> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return json(413, { error: "Request too large" });
  if (!request.body) return json(400, { error: "Body must be JSON" });
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes + 1 - size;
      const chunk = value.slice(0, remaining);
      chunks.push(chunk);
      size += chunk.length;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return json(413, { error: "Request too large" });
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return { body: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return json(400, { error: "Body must be JSON" });
  }
}

/** The account behind the bearer token, or the refusal. A missing or unknown token spends from a per-IP budget. */
async function caller(ctx: any, request: Request): Promise<{ user_id: Id<"users"> } | Response> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const who: { user_id: Id<"users">; push_relay_enabled: boolean } | null = token
    ? await ctx.runQuery(internal.pushReceipts.pushRelayCaller, { api_token: token })
    : null;
  if (who) {
    if (!who.push_relay_enabled) return json(403, { error: "Push relay is not enabled for this account" });
    return who;
  }
  const guard = PUSH_RELAY_LIMITS.unknown_token_per_minute;
  return (
    (await keyRateLimited(ctx, `push-relay-unknown:${clientIp(request)}`, guard.max, guard.window_ms, true)) ??
    json(401, { error: "Missing, unknown, revoked or expired codecast.sh API token" })
  );
}

/** Admits all related windows together. Fails closed: a limiter error answers 503. */
async function spend(ctx: any, takes: Array<{ key: string; n: number; max: number; window_ms: number }>, error = "Too many pushes"): Promise<Response | null> {
  try {
    const res: { ok: boolean; retry_after_ms?: number } = await ctx.runMutation(internal.ipRateLimit.takeMany, { takes });
    if (res.ok) return null;
    const fallback = Math.max(...takes.map((take) => take.window_ms));
    return json(429, { error }, { "Retry-After": String(Math.ceil((res.retry_after_ms ?? fallback) / 1000)) });
  } catch {
    return json(503, { error: "Temporarily unavailable, retry shortly" }, { "Retry-After": "5" });
  }
}

const expoRequest = (payload: unknown): RequestInit => ({ method: "POST", headers: expoPushHeaders(), body: JSON.stringify(payload) });

/** Expo's answer as it came, or a 502 when Expo could not be reached or answered something else. */
async function forward(send: () => Promise<Response>, onPayload?: (payload: unknown) => Promise<void>): Promise<Response> {
  try {
    const res = await send();
    const text = await res.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return json(502, { error: `Expo answered ${res.status} without JSON` });
    }
    if (onPayload) await onPayload(payload);
    return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
  } catch {
    return json(502, { error: "Expo could not be reached" });
  }
}

function successfulTicketIds(payload: unknown): string[] {
  const data = payload && typeof payload === "object" ? (payload as { data?: unknown }).data : null;
  if (!Array.isArray(data)) return [];
  return data.filter((ticket) => ticket?.status === "ok" && typeof ticket.id === "string").map((ticket) => ticket.id);
}

export const pushRelaySend = httpAction(async (ctx, request) => {
  const who = await caller(ctx, request);
  if (who instanceof Response) return who;
  const read = await readBody(request);
  if (read instanceof Response) return read;
  const parsed = parseRelayMessages(read.body);
  if ("error" in parsed) return json(400, { error: parsed.error });
  const stamped = stampRelayMessages(parsed.messages, String(who.user_id));
  if ("error" in stamped) return json(400, { error: stamped.error });
  const messages = stamped.messages;
  const n = messages.length;
  const limited = await spend(ctx, [
    { key: `push-relay-min:${who.user_id}`, n, ...PUSH_RELAY_LIMITS.messages_per_minute },
    { key: `push-relay-hour:${who.user_id}`, n, ...PUSH_RELAY_LIMITS.messages_per_hour },
    { key: "push-relay-global-min", n, ...PUSH_RELAY_LIMITS.global_messages_per_minute },
    { key: "push-relay-global-hour", n, ...PUSH_RELAY_LIMITS.global_messages_per_hour },
  ]);
  if (limited) return limited;
  return await forward(
    () => fetch("https://exp.host/--/api/v2/push/send", expoRequest(messages)),
    async (payload) => {
      const ticket_ids = successfulTicketIds(payload);
      if (ticket_ids.length) await ctx.runMutation(internal.pushReceipts.recordRelayTickets, { owner_id: who.user_id, ticket_ids });
    },
  );
});

export const pushRelayLiveActivity = httpAction(async (ctx, request) => {
  const who = await caller(ctx, request);
  if (who instanceof Response) return who;
  const read = await readBody(request, LIVE_ACTIVITY_RELAY_MAX_BODY_BYTES);
  if (read instanceof Response) return read;
  const parsed = parseRelayLiveActivity(read.body);
  if ("error" in parsed) return json(400, { error: parsed.error });
  // The caller cannot choose an APNs destination. Custom top-level keys carry
  // the same provenance as an ordinary relayed push without changing content-state.
  const stamped = stampRelayLiveActivity(parsed.request.payload, String(who.user_id));
  if ("error" in stamped) return json(400, { error: stamped.error });
  const payload = stamped.payload;
  const limited = await spend(ctx, [
    { key: `live-activity-relay-min:${who.user_id}`, n: 1, ...LIVE_ACTIVITY_RELAY_LIMITS.updates_per_minute },
    { key: `live-activity-relay-hour:${who.user_id}`, n: 1, ...LIVE_ACTIVITY_RELAY_LIMITS.updates_per_hour },
    { key: "live-activity-relay-global-min", n: 1, ...LIVE_ACTIVITY_RELAY_LIMITS.global_updates_per_minute },
    { key: "live-activity-relay-global-hour", n: 1, ...LIVE_ACTIVITY_RELAY_LIMITS.global_updates_per_hour },
  ], "Too many Live Activity updates");
  if (limited) return limited;

  let result: ApnsSendResult;
  try {
    result = await sendApns(ctx, {
      token: parsed.request.token,
      topic: APNS_LIVE_ACTIVITY_TOPIC,
      pushType: "liveactivity",
      priority: parsed.request.priority,
      environment: "production",
      payload,
    });
  } catch {
    result = { ok: false, status: 0, reason: "APNs could not be reached" };
  }
  // APNs has answered. A failed audit write must not read as a failed send,
  // which the sender would repeat.
  try {
    await ctx.runMutation(internal.pushReceipts.recordLiveActivityRelaySend, {
      owner_id: who.user_id,
      token_hash: await sha256Hex(parsed.request.token),
      event: parsed.request.payload.aps.event as "start" | "update" | "end",
      apns_status: result.status,
      apns_id: result.apnsId,
    });
  } catch (error) {
    console.error("Live Activity relay send was not recorded:", who.user_id, error);
  }
  if (result.ok) return json(200, { ok: true, status: 200, ...(result.apnsId ? { apns_id: result.apnsId } : {}) });
  return json(502, {
    ok: false,
    status: 502,
    reason: result.reason,
    apns_status: result.status,
    ...(result.apnsId ? { apns_id: result.apnsId } : {}),
  });
});

export const pushRelayReceipts = httpAction(async (ctx, request) => {
  const who = await caller(ctx, request);
  if (who instanceof Response) return who;
  const limited = await spend(ctx, [
    { key: `push-relay-receipts:${who.user_id}`, n: 1, ...PUSH_RELAY_LIMITS.receipt_requests_per_minute },
    { key: "push-relay-receipts-global", n: 1, ...PUSH_RELAY_LIMITS.global_receipt_requests_per_minute },
  ]);
  if (limited) return limited;
  const read = await readBody(request);
  if (read instanceof Response) return read;
  const parsed = parseRelayReceiptIds(read.body);
  if ("error" in parsed) return json(400, { error: parsed.error });
  const ids: string[] = await ctx.runQuery(internal.pushReceipts.ownedRelayTickets, { owner_id: who.user_id, ids: parsed.ids });
  if (!ids.length) return json(200, { data: {} });
  return await forward(() => fetch("https://exp.host/--/api/v2/push/getReceipts", expoRequest({ ids })));
});

export function registerPushRelayRoutes(http: HttpRouter): void {
  http.route({ path: PUSH_RELAY_SEND_PATH, method: "POST", handler: pushRelaySend });
  http.route({ path: PUSH_RELAY_LIVE_ACTIVITY_PATH, method: "POST", handler: pushRelayLiveActivity });
  http.route({ path: PUSH_RELAY_RECEIPTS_PATH, method: "POST", handler: pushRelayReceipts });
}
