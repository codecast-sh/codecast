/**
 * Pure, React-Native-free planning for push-notification taps.
 *
 * A notification tap can arrive at any point in the app lifecycle: cold start
 * before Expo Router's root navigator mounts, mid-transition from the lock
 * screen while UIKit is activating the scene, while signed out on the login
 * screen, twice for the same cold-start tap (live listener + getLastResponse),
 * or with a null/malformed payload on iOS (`EXNotificationSerializer` sends
 * `NSNull` when `userInfo.body` is absent). Keeping the payload parsing,
 * deduplication, readiness gate and stack-navigation choice pure makes every
 * crash mode directly unit-testable.
 */

import {
  CALL_GUEST_WAITING_PUSH_TYPE,
  CALL_PUSH_ACTION_DECLINE,
  CALL_PUSH_TYPE_MISSED,
  parseCallRingPush,
  parseRecordingSummaryPush,
} from '@codecast/shared/contracts';
import { mobileNotificationRoute } from './linkRoutes';
import { insideTabs, isTabAddress } from './tabNavigation';

/** Call rings and guest-at-the-door pushes expire after 45 s; don't join a dead call later. */
export const CALL_PUSH_TTL_MS = 45_000;

export type PlannedNotificationAction =
  | {
      kind: 'huddle_decline';
      inviteId: string;
      requiresAuth: true;
      requiresForeground: false;
      ttlMs: number;
    }
  | {
      kind: 'huddle_join';
      inviteId: string;
      roomKey: string;
      requiresAuth: true;
      requiresForeground: true;
      ttlMs: number;
    }
  | {
      kind: 'guest_waiting';
      roomKey: string;
      requiresAuth: true;
      requiresForeground: true;
      ttlMs: number;
    }
  | {
      kind: 'route';
      route: string;
      conversationId?: string;
      requiresAuth: false;
      requiresForeground: true;
      ttlMs?: undefined;
    };

export type NotificationRunEnv = {
  now: number;
  receivedAt: number;
  navReady: boolean;
  appActive: boolean;
  isAuthenticated: boolean;
  isLoading: boolean;
  inAuthGroup: boolean;
};

export type NotificationRunVerdict = 'run' | 'wait' | 'drop';

export type NotificationNavDecision =
  | { kind: 'tab'; route: string }
  | { kind: 'push'; route: string }
  | { kind: 'replace'; route: string }
  | { kind: 'noop' };

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Safely reads `response.notification.request.content.data` as a plain object.
 * Never throws, even if the response is null/partial or iOS serialized `data`
 * as `null` (`[NSNull null]` when `userInfo.body` is absent).
 */
export function notificationResponseData(response: unknown): Record<string, unknown> {
  const raw = (response as any)?.notification?.request?.content?.data;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed JSON string payload — fall through to empty object.
    }
  }
  return {};
}

/**
 * Stable key for deduplicating a notification response delivered through BOTH
 * `getLastNotificationResponseAsync` and `addNotificationResponseReceivedListener`
 * (or replayed across a remount when native `lastResponse` is still set).
 */
export function notificationResponseKey(response: unknown): string | null {
  const notif = (response as any)?.notification;
  const id = nonEmptyString(notif?.request?.identifier);
  if (!id) return null;
  const action = nonEmptyString((response as any)?.actionIdentifier) ?? '';
  const date = typeof notif?.date === 'number' && Number.isFinite(notif.date) ? String(notif.date) : '';
  return `${id}|${action}|${date}`;
}

/** Bounded FIFO deduplicator for handled notification responses. */
export class NotificationResponseDeduper {
  private readonly seen = new Set<string>();
  private readonly cap: number;

  constructor(cap = 64) {
    this.cap = cap;
  }

  /** Returns true the first time a response is seen; false on duplicates. */
  claim(response: unknown): boolean {
    const key = notificationResponseKey(response);
    if (!key) return true;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > this.cap) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }
}

/**
 * Turns a notification response into a concrete action. Never throws.
 */
export function planNotificationAction(response: unknown): PlannedNotificationAction {
  const data = notificationResponseData(response);
  const actionIdentifier = nonEmptyString((response as any)?.actionIdentifier);

  const ringPush = parseCallRingPush(data);
  if (ringPush) {
    if (actionIdentifier === CALL_PUSH_ACTION_DECLINE) {
      return {
        kind: 'huddle_decline',
        inviteId: ringPush.invite_id,
        requiresAuth: true,
        requiresForeground: false,
        ttlMs: CALL_PUSH_TTL_MS,
      };
    }
    return {
      kind: 'huddle_join',
      inviteId: ringPush.invite_id,
      roomKey: ringPush.room_key,
      requiresAuth: true,
      requiresForeground: true,
      ttlMs: CALL_PUSH_TTL_MS,
    };
  }

  const recordingPush = parseRecordingSummaryPush(data);
  if (recordingPush) {
    return {
      kind: 'route',
      route: `/recording/${encodeURIComponent(recordingPush.recordingId)}`,
      requiresAuth: false,
      requiresForeground: true,
    };
  }

  if (data.type === CALL_GUEST_WAITING_PUSH_TYPE && typeof data.room_key === 'string' && data.room_key) {
    return {
      kind: 'guest_waiting',
      roomKey: data.room_key,
      requiresAuth: true,
      requiresForeground: true,
      ttlMs: CALL_PUSH_TTL_MS,
    };
  }

  if (data.type === CALL_PUSH_TYPE_MISSED) {
    return {
      kind: 'route',
      route: '/(tabs)/chat',
      requiresAuth: false,
      requiresForeground: true,
    };
  }

  if (data.type === 'aggregate') {
    return {
      kind: 'route',
      route: '/(tabs)/notifications',
      requiresAuth: false,
      requiresForeground: true,
    };
  }

  const conversationId = nonEmptyString(data.conversationId);
  const channelId = nonEmptyString(data.channelId);
  const threadRootId = nonEmptyString(data.threadRootId);
  const messageId = nonEmptyString(data.messageId);

  if (channelId && threadRootId) {
    const query = new URLSearchParams({ channel: channelId });
    if (messageId) query.set('m', messageId);
    return {
      kind: 'route',
      route: `/chat/thread/${encodeURIComponent(threadRootId)}?${query.toString()}`,
      conversationId,
      requiresAuth: false,
      requiresForeground: true,
    };
  }

  let route = '/(tabs)/inbox';
  try {
    route = mobileNotificationRoute({
      link: nonEmptyString(data.link) ?? nonEmptyString(data.url),
      entity_type: nonEmptyString(data.entity_type),
      entity_id: nonEmptyString(data.entity_id),
      chat_message_id: messageId,
      conversation_id: conversationId,
    });
  } catch {
    route = conversationId ? `/session/${encodeURIComponent(conversationId)}` : '/(tabs)/inbox';
  }

  return {
    kind: 'route',
    route,
    conversationId,
    requiresAuth: false,
    requiresForeground: true,
  };
}

/**
 * Decides whether a planned notification action may run right now, should wait
 * for navigation/foreground/auth readiness, or has expired and should be dropped.
 */
export function canRunNotificationAction(
  plan: PlannedNotificationAction,
  env: NotificationRunEnv,
): NotificationRunVerdict {
  if (plan.ttlMs !== undefined && env.now - env.receivedAt > plan.ttlMs) {
    return 'drop';
  }
  if (plan.requiresAuth && !env.isAuthenticated) {
    return 'wait';
  }
  if (plan.requiresForeground) {
    if (!env.navReady || !env.appActive) return 'wait';
    // Never fight RealAuthGate's `/auth/login` redirect when signed out. Note
    // that while `isLoading` is true on a local-first signed-in cold launch,
    // non-auth routes ARE allowed to open immediately once navReady & active.
    if (env.inAuthGroup || (!env.isLoading && !env.isAuthenticated)) return 'wait';
  }
  return 'run';
}

function normalizePath(p: string): string {
  const withoutQuery = p.split(/[?#]/)[0] ?? '';
  return withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery || '/';
}

/**
 * Picks the safest single stack operation for navigating from a push tap:
 *  - Tab targets always go through `goToTab` (never stacked).
 *  - Already on the exact same screen with no query params → noop (avoid
 *    pushing a duplicate copy on top of itself).
 *  - Currently on a pushed non-modal screen → `replace` in one atomic op so
 *    repeated notification taps keep `(tabs)` at the root instead of piling up
 *    live `SessionScreen` / Reanimated / store-listener stacks in RAM.
 *  - Currently inside `(tabs)` or on the full-screen `call` modal → `push`.
 */
export function chooseNotificationNav(
  route: string,
  env: { pathname: string; segments: readonly string[] },
): NotificationNavDecision {
  if (isTabAddress(route)) {
    return { kind: 'tab', route };
  }
  const targetPath = normalizePath(route);
  const currentPath = normalizePath(env.pathname);
  const hasQuery = route.includes('?');

  if (targetPath === currentPath) {
    return hasQuery ? { kind: 'replace', route } : { kind: 'noop' };
  }
  if (!insideTabs(env.segments) && env.segments[0] !== 'call' && env.segments[0] !== 'auth') {
    return { kind: 'replace', route };
  }
  return { kind: 'push', route };
}
