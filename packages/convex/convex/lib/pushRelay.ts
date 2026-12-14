// The push relay: how a self-hosted deployment sends phone pushes through
// codecast.sh, so the official app's Expo project can require an access token
// ("push security") without cutting self-hosters off.
//
// Two sides share this leaf. The sender is any deployment with PUSH_RELAY_URL
// and PUSH_RELAY_TOKEN set: notifications.sendPushNotification and the receipt
// sweep post to the relay instead of exp.host. The relay is codecast.sh's own
// route (lib/pushRelayRoutes.ts): it checks the codecast.sh account token,
// rate-limits per account and forwards to Expo with codecast.sh's
// EXPO_ACCESS_TOKEN. Unset, every deployment talks to exp.host exactly as before.
//
// Only Expo pushes go through it. Live Activities and CallKit rings go to APNs
// directly (apns.ts) with the deployment's own key, never through the relay.
//
// A leaf with no Convex imports, so actions, routes and tests all use it.
import {
  CALL_GUEST_WAITING_PUSH_TYPE,
  CALL_PUSH_CATEGORY,
  CALL_PUSH_SOUND,
  CALL_PUSH_TYPE_MISSED,
  CALL_PUSH_TYPE_RING,
} from "@codecast/shared/contracts";
import { ROUTING_KEYS } from "./pushPrivacy";

/** Under /cli/, a prefix both public proxies forward to HTTP actions (infra/convex-host, infra/convex-proxy). */
export const PUSH_RELAY_SEND_PATH = "/cli/push-relay/send";
export const PUSH_RELAY_RECEIPTS_PATH = "/cli/push-relay/receipts";

/** Expo's own cap on messages per send request and ids per receipts request. */
export const PUSH_RELAY_MAX_MESSAGES = 100;
export const PUSH_RELAY_MAX_RECEIPT_IDS = 1000;
/** A push payload past this does not fit APNs's 4 KB anyway. */
export const PUSH_RELAY_MAX_MESSAGE_BYTES = 4096;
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

export type PushRelayConfig = { sendUrl: string; receiptsUrl: string; token: string; fullContent: boolean };

/**
 * The relay this deployment sends through, or null to talk to exp.host.
 * PUSH_RELAY_URL is the relay's origin (https://convex.codecast.sh), and both
 * variables must be set. PUSH_RELAY_FULL_CONTENT=1 sends pushes as built;
 * otherwise a relayed push is the stripped one (lib/pushPrivacy.ts).
 */
export function pushRelayConfig(env: Record<string, string | undefined> = process.env): PushRelayConfig | null {
  const base = env.PUSH_RELAY_URL?.trim().replace(/\/+$/, "");
  const token = env.PUSH_RELAY_TOKEN?.trim();
  if (!base || !token) return null;
  return {
    sendUrl: `${base}${PUSH_RELAY_SEND_PATH}`,
    receiptsUrl: `${base}${PUSH_RELAY_RECEIPTS_PATH}`,
    token,
    fullContent: env.PUSH_RELAY_FULL_CONTENT === "1",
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

const isStr = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
const isInt = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isPlainObject = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);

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
    if (new TextEncoder().encode(JSON.stringify(m)).length > PUSH_RELAY_MAX_MESSAGE_BYTES) {
      return { error: `messages[${i}] is over ${PUSH_RELAY_MAX_MESSAGE_BYTES} bytes` };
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
