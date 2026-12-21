// The push relay: how a self-hosted deployment sends phone pushes through
// codecast.sh, so the official app's Expo project can require an access token
// ("push security") without cutting self-hosters off.
//
// Two sides share this leaf. The sender is any deployment with PUSH_RELAY_URL
// and PUSH_RELAY_TOKEN set: notifications.sendPushNotification, the receipt
// sweep and liveActivity.push post to the relay instead of Expo or APNs. The
// relay is codecast.sh's own route (lib/pushRelayRoutes.ts): it checks the
// codecast.sh account token, rate-limits per account and forwards with its own
// Expo access token or APNs key. Unset, every deployment sends directly as before.
//
// CallKit rings never go through it. They keep using direct APNs (apnsVoip.ts).
//
// A leaf with no Convex imports, so actions, routes and tests all use it.
import {
  CALL_GUEST_WAITING_PUSH_TYPE,
  CALL_PUSH_CATEGORY,
  CALL_PUSH_SOUND,
  CALL_PUSH_TYPE_MISSED,
  CALL_PUSH_TYPE_RING,
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_DETAIL_LIMIT,
  LIVE_ACTIVITY_DISMISS_AFTER_MS,
  LIVE_ACTIVITY_DISPLAYED_SESSIONS,
  LIVE_ACTIVITY_SCHEMA_VERSION,
  LIVE_ACTIVITY_STALE_MS,
  LIVE_ACTIVITY_STATUSES,
  LIVE_ACTIVITY_TITLE_LIMIT,
  deriveLiveActivityState,
  type LiveActivityContentState,
  type LiveActivitySessionInput,
} from "@codecast/shared/contracts";
import { ROUTING_KEYS } from "./pushPrivacy";
import { EXPO_PUSH_MESSAGE_MAX_BYTES } from "./expoPushMessage";

/** Under /cli/, a prefix both public proxies forward to HTTP actions (infra/convex-host, infra/convex-proxy). */
export const PUSH_RELAY_SEND_PATH = "/cli/push-relay/send";
export const PUSH_RELAY_RECEIPTS_PATH = "/cli/push-relay/receipts";
export const PUSH_RELAY_LIVE_ACTIVITY_PATH = "/cli/push-relay/live-activity";

/** Expo's own cap on messages per send request and ids per receipts request. */
export const PUSH_RELAY_MAX_MESSAGES = 100;
export const PUSH_RELAY_MAX_RECEIPT_IDS = 1000;
/** A push payload past this does not fit APNs's 4 KB anyway. Checked on the stamped message. */
export const PUSH_RELAY_MAX_MESSAGE_BYTES = 4096;
/** Room a sender leaves for the relay's account stamp (a 32-char id plus keys). */
export const PUSH_RELAY_STAMP_RESERVE_BYTES = 256;
/** The wire limit a sender holds a push to: preflight and POST both use it. */
export const expoWireLimit = (relayConfigured: boolean) =>
  EXPO_PUSH_MESSAGE_MAX_BYTES - (relayConfigured ? PUSH_RELAY_STAMP_RESERVE_BYTES : 0);
/** The whole request body: a full batch of full messages, plus the JSON around it. */
export const PUSH_RELAY_MAX_BODY_BYTES = PUSH_RELAY_MAX_MESSAGES * PUSH_RELAY_MAX_MESSAGE_BYTES + 4096;

/** Per account. Windows stay within the hour ipRateLimit's prune keeps. */
export const PUSH_RELAY_LIMITS = {
  messages_per_minute: { max: 300, window_ms: 60_000 },
  messages_per_hour: { max: 5_000, window_ms: 3_600_000 },
  /** Shared across every relay account, after that account's own admission. */
  global_messages_per_minute: { max: 3_000, window_ms: 60_000 },
  global_messages_per_hour: { max: 50_000, window_ms: 3_600_000 },
  receipt_requests_per_minute: { max: 30, window_ms: 60_000 },
  global_receipt_requests_per_minute: { max: 300, window_ms: 60_000 },
  /** Requests with a missing or unknown token, per IP. */
  unknown_token_per_minute: { max: 20, window_ms: 60_000 },
} as const;

export type PushRelayConfig = { sendUrl: string; receiptsUrl: string; liveActivityUrl: string; token: string; fullContent: boolean; liveActivityFullContent: boolean };

/**
 * The relay this deployment sends through, or null to talk to Expo and APNs.
 * PUSH_RELAY_URL is the relay's origin (https://convex.codecast.sh), and both
 * variables must be set. PUSH_RELAY_FULL_CONTENT=1 sends pushes as built and
 * PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT=1 does the same for Live Activities
 * (each is its own opt-in); otherwise they are stripped before they leave.
 */
export function pushRelayConfig(env: Record<string, string | undefined> = process.env): PushRelayConfig | null {
  const base = env.PUSH_RELAY_URL?.trim().replace(/\/+$/, "");
  const token = env.PUSH_RELAY_TOKEN?.trim();
  if (!base || !token) return null;
  return {
    sendUrl: `${base}${PUSH_RELAY_SEND_PATH}`,
    receiptsUrl: `${base}${PUSH_RELAY_RECEIPTS_PATH}`,
    liveActivityUrl: `${base}${PUSH_RELAY_LIVE_ACTIVITY_PATH}`,
    token,
    fullContent: env.PUSH_RELAY_FULL_CONTENT === "1",
    liveActivityFullContent: env.PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT === "1",
  };
}

/** Headers for a request to the relay. */
export function pushRelayHeaders(relay: PushRelayConfig): Record<string, string> {
  return { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${relay.token}` };
}

/** Headers for a request to Expo's push API, with the access token when this deployment has one. */
export function expoPushHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const token = env.EXPO_ACCESS_TOKEN?.trim();
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

const EXPO_PUSH_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{1,256}\]$/;
const SHORT_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const PRIORITIES = new Set(["default", "normal", "high"]);
const INTERRUPTION_LEVELS = new Set(["active", "passive", "time-sensitive"]);
const MAX_TTL_S = 28 * 24 * 3600;

const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const isInt = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Direct regulated pushes keep call routing ids (pushPrivacy.ts). The relay
// deliberately does not: none of its notification types may open or ring a call.
const RELAY_ROUTING_KEYS: readonly string[] = ROUTING_KEYS.filter((key) => key !== "room_key" && key !== "invite_id");
const ROUTING_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CODE_ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:@#/-]{0,127}$/;
const BLOCKED_PUSH_TYPES = new Set<string>([CALL_PUSH_TYPE_RING, CALL_PUSH_TYPE_MISSED, CALL_GUEST_WAITING_PUSH_TYPE]);

function validRelayData(data: unknown): boolean {
  if (!isPlainObject(data)) return false;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!RELAY_ROUTING_KEYS.includes(key)) return false;
    if (key === "count") {
      if (!isInt(value, 0, 99_999)) return false;
    } else if (key === "notificationSeq") {
      if (!isInt(value, 0, 1_000_000_000)) return false;
    } else {
      const pattern = key === "entity_id" ? CODE_ENTITY_ID : ROUTING_ID;
      if (typeof value !== "string" || !pattern.test(value) || value.includes("://")) return false;
    }
  }
  const type = (data as { type?: unknown }).type;
  return typeof type !== "string" || !BLOCKED_PUSH_TYPES.has(type);
}

// Every field the sender writes (notifications.sendPushNotification), and no
// other: an Expo option nobody here sends has no reason to cross the relay.
const FIELD_RULES: Record<string, (v: unknown) => boolean> = {
  to: (v) => typeof v === "string" && EXPO_PUSH_TOKEN.test(v),
  title: (v) => isStr(v, 512),
  subtitle: (v) => isStr(v, 512),
  body: (v) => isStr(v, 2048),
  data: validRelayData,
  sound: (v) => typeof v === "string" && v !== CALL_PUSH_SOUND && SHORT_NAME.test(v),
  ttl: (v) => isInt(v, 0, MAX_TTL_S),
  priority: (v) => typeof v === "string" && PRIORITIES.has(v),
  channelId: (v) => typeof v === "string" && SHORT_NAME.test(v),
  categoryId: (v) => typeof v === "string" && v !== CALL_PUSH_CATEGORY && SHORT_NAME.test(v),
  interruptionLevel: (v) => typeof v === "string" && INTERRUPTION_LEVELS.has(v),
  badge: (v) => isInt(v, 0, 99_999),
  mutableContent: (v) => typeof v === "boolean",
};

/** The batch a relay request carries, or what is wrong with it. */
export function parseRelayMessages(body: unknown): { messages: Record<string, unknown>[] } | { error: string } {
  const messages = isPlainObject(body) ? (body as { messages?: unknown }).messages : undefined;
  if (!Array.isArray(messages) || messages.length === 0) return { error: "messages must be a non-empty array" };
  if (messages.length > PUSH_RELAY_MAX_MESSAGES) return { error: `at most ${PUSH_RELAY_MAX_MESSAGES} messages per request` };
  for (const [i, m] of messages.entries()) {
    if (!isPlainObject(m)) return { error: `messages[${i}] must be an object` };
    if (typeof (m as any).to !== "string") return { error: `messages[${i}].to must be one Expo push token` };
    for (const [key, value] of Object.entries(m as Record<string, unknown>)) {
      const rule = FIELD_RULES[key];
      if (!rule) return { error: `messages[${i}].${key} is not accepted` };
      if (!rule(value)) return { error: `messages[${i}].${key} is not valid` };
    }
  }
  return { messages: messages as Record<string, unknown>[] };
}

const RECEIPT_ID = /^[A-Za-z0-9-]{1,64}$/;

/** The ticket ids a receipts request asks about, or what is wrong with them. */
export function parseRelayReceiptIds(body: unknown): { ids: string[] } | { error: string } {
  const ids = isPlainObject(body) ? (body as { ids?: unknown }).ids : undefined;
  if (!Array.isArray(ids) || ids.length === 0) return { error: "ids must be a non-empty array" };
  if (ids.length > PUSH_RELAY_MAX_RECEIPT_IDS) return { error: `at most ${PUSH_RELAY_MAX_RECEIPT_IDS} ids per request` };
  if (!ids.every((id) => typeof id === "string" && RECEIPT_ID.test(id))) return { error: "ids must be Expo ticket ids" };
  return { ids: [...new Set(ids as string[])] };
}

// A strip row with its words taken out: the project as its title, and a
// detail only the status implies.
export function stripLiveActivitySession(row: LiveActivitySessionInput): LiveActivitySessionInput {
  const detail = row.status === "waiting" ? "Waiting for your input" : row.status === "failed" ? "The agent stopped" : null;
  return { ...row, title: row.project ?? "Session", detail };
}

// Strip an already-merged state too. Aggregate fields come from the original
// because the wire holds only the displayed sessions.
export function stripLiveActivityContentState(state: LiveActivityContentState): LiveActivityContentState {
  const sessions: LiveActivitySessionInput[] = state.sessions.map((session) => ({
    ...session,
    detail: session.detail ?? null,
    project: session.project ?? null,
    startedAt: Date.parse(session.startedAt),
    updatedAt: Date.parse(session.updatedAt),
  }));
  const stripped = deriveLiveActivityState(sessions.map(stripLiveActivitySession), Date.parse(state.updatedAt));
  return {
    ...stripped,
    live: state.live,
    waiting: state.waiting,
    overflow: state.overflow,
    status: state.status,
    headline: state.sessions.length > 1 ? state.headline : stripped.headline,
  };
}

export interface LiveActivityPushArgs {
  event: "start" | "update" | "end";
  content_state: LiveActivityContentState;
  alert?: { title: string; body: string };
  urgent: boolean;
  now: number;
  // An end because the person turned the strip off: gone at once, no linger.
  dismiss_now?: boolean;
}

// The alert body when the strip has no detail. A banner that repeats the
// headline reads as a bug.
export function liveActivityStrapline(state: LiveActivityContentState): string {
  if (state.waiting > 0) return "An agent needs you";
  if (state.live > 1) return `${state.live} sessions on your Lock Screen`;
  return "Now on your Lock Screen";
}

// Apple's Live Activity payload. Attributes belong only on a start, stale-date
// on every event and a dismissal date on the final picture.
export function buildLiveActivityPayload(args: LiveActivityPushArgs): { aps: Record<string, unknown> } {
  const seconds = Math.floor(args.now / 1000);
  const aps: Record<string, unknown> = {
    timestamp: seconds,
    event: args.event,
    "content-state": args.content_state,
    "stale-date": Math.floor((args.now + LIVE_ACTIVITY_STALE_MS) / 1000),
    "relevance-score": args.content_state.waiting > 0 ? 100 : args.content_state.live > 0 ? 50 : 10,
  };
  if (args.event === "start") {
    aps["attributes-type"] = LIVE_ACTIVITY_ATTRIBUTES_TYPE;
    aps.attributes = {};
    aps.alert = args.alert ?? { title: args.content_state.headline, body: liveActivityStrapline(args.content_state) };
  }
  if (args.event === "end") aps["dismissal-date"] = Math.floor((args.now + (args.dismiss_now ? 0 : LIVE_ACTIVITY_DISMISS_AFTER_MS)) / 1000);
  return { aps };
}

// Live Activities share the relay account and token, but not the ordinary push
// budgets. A sender coalesces each activity to one update per 15 seconds. These
// windows allow twice the ordinary push volume without letting activity traffic
// starve notification delivery.
export const LIVE_ACTIVITY_RELAY_LIMITS = {
  updates_per_minute: { max: 600, window_ms: 60_000 },
  updates_per_hour: { max: 10_000, window_ms: 3_600_000 },
  global_updates_per_minute: { max: 6_000, window_ms: 60_000 },
  global_updates_per_hour: { max: 100_000, window_ms: 3_600_000 },
} as const;

// Well under the end lease (lib/liveActivityRefresh): a hung relay must not outlive it.
export const LIVE_ACTIVITY_RELAY_TIMEOUT_MS = 20_000;
export const LIVE_ACTIVITY_RELAY_MAX_BODY_BYTES = 8192;
// What the sender shrinks to: headroom under APNs's 4 KB for the relay's account stamp.
export const LIVE_ACTIVITY_RELAY_SENDER_TARGET_BYTES = 3584;

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** The two keys the relay adds so a relayed push shows where it came from. */
const relayStamp = (account: string) => ({ codecast_relay: "codecast.sh", codecast_relay_account: account });

/** Messages as they leave the relay, or what is over the 4 KB limit. */
export function stampRelayMessages(
  messages: Record<string, unknown>[],
  account: string,
): { messages: Record<string, unknown>[] } | { error: string } {
  const stamped = messages.map((message) => ({
    ...message,
    data: { ...((message.data ?? {}) as Record<string, unknown>), ...relayStamp(account) },
  }));
  for (const [i, m] of stamped.entries()) {
    if (jsonBytes(m) > PUSH_RELAY_MAX_MESSAGE_BYTES) return { error: `messages[${i}] is over ${PUSH_RELAY_MAX_MESSAGE_BYTES} bytes` };
  }
  return { messages: stamped };
}

/** A Live Activity payload as it leaves the relay, or that it is over APNs's 4 KB. */
export function stampRelayLiveActivity<P extends object>(payload: P, account: string): { payload: P & ReturnType<typeof relayStamp> } | { error: string } {
  const stamped = { ...payload, ...relayStamp(account) };
  if (jsonBytes(stamped) > PUSH_RELAY_MAX_MESSAGE_BYTES) return { error: "payload is too large" };
  return { payload: stamped };
}

/** The payload as the relay accepts it. Long or multi-byte strings can pass its
 *  byte cap, so rows give up their detail first, then leave from the bottom
 *  into `overflow`. */
export function buildRelayLiveActivityPayload(args: LiveActivityPushArgs): { aps: Record<string, unknown> } {
  let state = args.content_state;
  for (;;) {
    const payload = buildLiveActivityPayload({ ...args, content_state: state });
    if (jsonBytes(payload) <= LIVE_ACTIVITY_RELAY_SENDER_TARGET_BYTES) return payload;
    if (state.sessions.some((session) => session.detail !== undefined)) {
      state = { ...state, sessions: state.sessions.map(({ detail: _detail, ...session }) => session) };
    } else if (state.sessions.length > 1) {
      state = { ...state, sessions: state.sessions.slice(0, -1), overflow: state.overflow + 1 };
    } else return payload;
  }
}

const APNS_DEVICE_TOKEN = /^[0-9a-f]{32,256}$/i;
const LIVE_ACTIVITY_EVENTS = new Set(["start", "update", "end"]);
const LIVE_ACTIVITY_CLOCK_SKEW_MS = 5 * 60_000;
const LIVE_ACTIVITY_MAX_APNS_DELAY_S = 24 * 3600;

export interface LiveActivityRelayRequest {
  token: string;
  priority: 5 | 10;
  payload: { aps: Record<string, unknown> };
}

function keyError(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[] = allowed): string | null {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) return `${key} is not accepted`;
  for (const key of required) if (!Object.prototype.hasOwnProperty.call(value, key)) return `${key} is required`;
  return null;
}

function isoTimeInRange(value: unknown, min: number, max: number): boolean {
  if (typeof value !== "string" || value.length > 64) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time >= min && time <= max && new Date(time).toISOString() === value;
}

function contentStateError(value: unknown, now: number): string | null {
  if (!isPlainObject(value)) return "must be an object";
  const state = value as Record<string, unknown>;
  const keys = ["version", "headline", "detail", "status", "live", "waiting", "overflow", "sessions", "updatedAt"];
  const wrongKeys = keyError(state, keys);
  if (wrongKeys) return wrongKeys;
  if (state.version !== LIVE_ACTIVITY_SCHEMA_VERSION) return "version is not valid";
  if (!isStr(state.headline, LIVE_ACTIVITY_TITLE_LIMIT) || state.headline.length === 0) return "headline is not valid";
  if (state.detail !== null && (!isStr(state.detail, LIVE_ACTIVITY_DETAIL_LIMIT) || state.detail.length === 0)) return "detail is not valid";
  if (typeof state.status !== "string" || !LIVE_ACTIVITY_STATUSES.includes(state.status as any)) return "status is not valid";
  for (const key of ["live", "waiting", "overflow"]) if (!isInt(state[key], 0, 99_999)) return `${key} is not valid`;
  if ((state.waiting as number) > (state.live as number)) return "waiting is not valid";
  if (!Array.isArray(state.sessions) || state.sessions.length > LIVE_ACTIVITY_DISPLAYED_SESSIONS) return "sessions is not valid";
  if (!isoTimeInRange(state.updatedAt, now - LIVE_ACTIVITY_CLOCK_SKEW_MS, now + LIVE_ACTIVITY_CLOCK_SKEW_MS)) return "updatedAt is not valid";

  const sessionKeys = ["id", "title", "detail", "agent", "project", "status", "startedAt", "updatedAt"];
  const requiredSessionKeys = sessionKeys.filter((key) => key !== "detail" && key !== "project");
  for (const [index, row] of state.sessions.entries()) {
    if (!isPlainObject(row)) return `sessions[${index}] must be an object`;
    const session = row as Record<string, unknown>;
    const wrongSessionKeys = keyError(session, sessionKeys, requiredSessionKeys);
    if (wrongSessionKeys) return `sessions[${index}].${wrongSessionKeys}`;
    if (!isStr(session.id, 128) || session.id.length === 0) return `sessions[${index}].id is not valid`;
    if (!isStr(session.title, LIVE_ACTIVITY_TITLE_LIMIT) || session.title.length === 0) return `sessions[${index}].title is not valid`;
    if (session.detail !== undefined && (!isStr(session.detail, LIVE_ACTIVITY_DETAIL_LIMIT) || session.detail.length === 0)) return `sessions[${index}].detail is not valid`;
    if (!isStr(session.agent, 64) || session.agent.length === 0) return `sessions[${index}].agent is not valid`;
    if (session.project !== undefined && (!isStr(session.project, 256) || session.project.length === 0)) return `sessions[${index}].project is not valid`;
    if (typeof session.status !== "string" || !LIVE_ACTIVITY_STATUSES.includes(session.status as any)) return `sessions[${index}].status is not valid`;
    // No age limit: a session resumed after a year still starts when it did.
    for (const key of ["startedAt", "updatedAt"]) {
      if (!isoTimeInRange(session[key], 1, now + LIVE_ACTIVITY_CLOCK_SKEW_MS)) {
        return `sessions[${index}].${key} is not valid`;
      }
    }
  }
  return null;
}

/** One complete Live Activity APNs request, or the field the relay refuses. */
export function parseRelayLiveActivity(body: unknown, now = Date.now()): { request: LiveActivityRelayRequest } | { error: string } {
  if (!isPlainObject(body)) return { error: "Body must be an object" };
  const request = body as Record<string, unknown>;
  const requestKeys = keyError(request, ["token", "priority", "payload"]);
  if (requestKeys) return { error: requestKeys };
  if (typeof request.token !== "string" || !APNS_DEVICE_TOKEN.test(request.token)) return { error: "token is not valid" };
  if (request.priority !== 5 && request.priority !== 10) return { error: "priority is not valid" };
  if (!isPlainObject(request.payload)) return { error: "payload must be an object" };
  const payload = request.payload as Record<string, unknown>;
  const payloadKeys = keyError(payload, ["aps"]);
  if (payloadKeys) return { error: `payload.${payloadKeys}` };
  if (!isPlainObject(payload.aps)) return { error: "payload.aps must be an object" };
  const aps = payload.aps as Record<string, unknown>;
  if (typeof aps.event !== "string" || !LIVE_ACTIVITY_EVENTS.has(aps.event)) return { error: "payload.aps.event is not valid" };
  const event = aps.event;
  const commonKeys = ["timestamp", "event", "content-state", "stale-date", "relevance-score"];
  const eventKeys = event === "start" ? ["attributes-type", "attributes", "alert"] : event === "end" ? ["dismissal-date"] : [];
  const apsKeys = keyError(aps, [...commonKeys, ...eventKeys]);
  if (apsKeys) return { error: `payload.aps.${apsKeys}` };

  const nowSeconds = Math.floor(now / 1000);
  const minTime = nowSeconds - LIVE_ACTIVITY_CLOCK_SKEW_MS / 1000;
  const maxTime = nowSeconds + LIVE_ACTIVITY_CLOCK_SKEW_MS / 1000;
  if (!isInt(aps.timestamp, minTime, maxTime)) return { error: "payload.aps.timestamp is not valid" };
  if (!isInt(aps["stale-date"], aps.timestamp as number, nowSeconds + LIVE_ACTIVITY_MAX_APNS_DELAY_S)) return { error: "payload.aps.stale-date is not valid" };
  if (typeof aps["relevance-score"] !== "number" || !Number.isFinite(aps["relevance-score"]) || aps["relevance-score"] < 0 || aps["relevance-score"] > 100) {
    return { error: "payload.aps.relevance-score is not valid" };
  }
  const stateError = contentStateError(aps["content-state"], now);
  if (stateError) return { error: `payload.aps.content-state.${stateError}` };

  if (event === "start") {
    if (request.priority !== 10) return { error: "priority must be 10 for a start" };
    if (aps["attributes-type"] !== LIVE_ACTIVITY_ATTRIBUTES_TYPE) return { error: "payload.aps.attributes-type is not valid" };
    if (!isPlainObject(aps.attributes) || Object.keys(aps.attributes).length > 0) return { error: "payload.aps.attributes is not valid" };
    if (!isPlainObject(aps.alert)) return { error: "payload.aps.alert must be an object" };
    const alert = aps.alert as Record<string, unknown>;
    const alertKeys = keyError(alert, ["title", "body"]);
    if (alertKeys) return { error: `payload.aps.alert.${alertKeys}` };
    if (!isStr(alert.title, LIVE_ACTIVITY_TITLE_LIMIT) || alert.title.length === 0) return { error: "payload.aps.alert.title is not valid" };
    if (!isStr(alert.body, LIVE_ACTIVITY_DETAIL_LIMIT) || alert.body.length === 0) return { error: "payload.aps.alert.body is not valid" };
  } else if (event === "end") {
    if (request.priority !== 10) return { error: "priority must be 10 for an end" };
    if (!isInt(aps["dismissal-date"], aps.timestamp as number, nowSeconds + LIVE_ACTIVITY_MAX_APNS_DELAY_S)) return { error: "payload.aps.dismissal-date is not valid" };
  }

  return { request: request as unknown as LiveActivityRelayRequest };
}

/** Send one already-built Live Activity request through the configured relay. */
export async function sendLiveActivityThroughRelay(
  relay: PushRelayConfig,
  request: LiveActivityRelayRequest,
): Promise<{ ok: boolean; status: number; reason?: string; retryAfterMs?: number; final?: boolean }> {
  try {
    // A start is not idempotent: cutting off one the relay delivered would be
    // retried into a second activity. Updates and ends can be repeated.
    const signal = request.payload.aps.event === "start" ? undefined : AbortSignal.timeout(LIVE_ACTIVITY_RELAY_TIMEOUT_MS);
    const res = await fetch(relay.liveActivityUrl, { method: "POST", headers: pushRelayHeaders(relay), body: JSON.stringify(request), signal });
    const body: unknown = await res.json().catch(() => null);
    const result = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
    const reason = typeof result?.reason === "string" ? result.reason : typeof result?.error === "string" ? result.error : undefined;
    const apnsStatus = typeof result?.apns_status === "number" ? result.apns_status : undefined;
    const retryAfterHeader = res.headers.get("retry-after");
    const retryAfter = retryAfterHeader === null ? Number.NaN : Number(retryAfterHeader);
    const retryAfterMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : undefined;
    // The same request would be refused again: the relay's own 400, 401 or 403,
    // or an APNs answer behind it that is neither a throttle nor a server fault.
    // APNs status 0 means the relay never reached APNs.
    const final = apnsStatus === undefined
      ? res.status === 400 || res.status === 401 || res.status === 403
      : apnsStatus !== 0 && apnsStatus !== 429 && apnsStatus < 500;
    return {
      ok: res.ok && result?.ok === true,
      status: apnsStatus ?? res.status,
      ...(reason ? { reason } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(final ? { final } : {}),
    };
  } catch {
    return { ok: false, status: 0, reason: "Push relay could not be reached" };
  }
}
