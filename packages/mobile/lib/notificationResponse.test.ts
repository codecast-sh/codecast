import { describe, expect, test } from 'bun:test';
import {
  CALL_PUSH_TTL_MS,
  NotificationResponseDeduper,
  canRunNotificationAction,
  chooseNotificationNav,
  notificationResponseData,
  notificationResponseKey,
  planNotificationAction,
} from './notificationResponse';
import {
  CALL_GUEST_WAITING_PUSH_TYPE,
  CALL_PUSH_ACTION_DECLINE,
  CALL_PUSH_ACTION_JOIN,
  CALL_PUSH_TYPE_MISSED,
  CALL_PUSH_TYPE_RING,
} from '@codecast/shared/contracts';

function makeResponse(data: unknown, opts?: { id?: string; action?: string; date?: number }) {
  return {
    actionIdentifier: opts?.action ?? 'expo.modules.notifications.actions.DEFAULT',
    notification: {
      date: opts?.date ?? 1_700_000_000,
      request: {
        identifier: opts?.id ?? 'notif-1',
        content: { data },
      },
    },
  };
}

describe('notificationResponseData', () => {
  test('returns empty object instead of throwing on null, undefined, or primitive data', () => {
    expect(notificationResponseData(null)).toEqual({});
    expect(notificationResponseData(undefined)).toEqual({});
    expect(notificationResponseData({})).toEqual({});
    expect(notificationResponseData(makeResponse(null))).toEqual({});
    expect(notificationResponseData(makeResponse(undefined))).toEqual({});
    expect(notificationResponseData(makeResponse(42))).toEqual({});
    expect(notificationResponseData(makeResponse(['not', 'an', 'object']))).toEqual({});
    expect(notificationResponseData(makeResponse('not-json'))).toEqual({});
  });

  test('parses JSON-encoded string data payloads', () => {
    expect(notificationResponseData(makeResponse('{"conversationId":"jx7abc"}'))).toEqual({
      conversationId: 'jx7abc',
    });
  });
});

describe('NotificationResponseDeduper', () => {
  test('claims a response once and rejects duplicate cold-start + listener deliveries', () => {
    const deduper = new NotificationResponseDeduper();
    const r = makeResponse({ conversationId: 'jx7abc' }, { id: 'req-42', date: 100 });
    expect(notificationResponseKey(r)).toBe('req-42|expo.modules.notifications.actions.DEFAULT|100');
    expect(deduper.claim(r)).toBe(true);
    expect(deduper.claim(r)).toBe(false);
    // Different action on the same notification is distinct
    const decline = makeResponse({ conversationId: 'jx7abc' }, { id: 'req-42', action: CALL_PUSH_ACTION_DECLINE, date: 100 });
    expect(deduper.claim(decline)).toBe(true);
  });

  test('evicts oldest keys past capacity', () => {
    const deduper = new NotificationResponseDeduper(2);
    const a = makeResponse({}, { id: 'a', date: 1 });
    const b = makeResponse({}, { id: 'b', date: 2 });
    const c = makeResponse({}, { id: 'c', date: 3 });
    expect(deduper.claim(a)).toBe(true);
    expect(deduper.claim(b)).toBe(true);
    expect(deduper.claim(c)).toBe(true);
    expect(deduper.claim(b)).toBe(false);
    expect(deduper.claim(a)).toBe(true);
  });
});

describe('planNotificationAction', () => {
  test('handles null/empty data gracefully without throwing (lands on inbox)', () => {
    expect(planNotificationAction(makeResponse(null))).toEqual({
      kind: 'route',
      route: '/(tabs)/inbox',
      conversationId: undefined,
      requiresAuth: false,
      requiresForeground: true,
    });
    expect(planNotificationAction(undefined)).toEqual({
      kind: 'route',
      route: '/(tabs)/inbox',
      conversationId: undefined,
      requiresAuth: false,
      requiresForeground: true,
    });
  });

  test('plans huddle join and background decline', () => {
    const join = planNotificationAction(
      makeResponse({ type: CALL_PUSH_TYPE_RING, invite_id: 'inv1', room_key: 'rk1' }, { action: CALL_PUSH_ACTION_JOIN }),
    );
    expect(join).toEqual({
      kind: 'huddle_join',
      inviteId: 'inv1',
      roomKey: 'rk1',
      requiresAuth: true,
      requiresForeground: true,
      ttlMs: CALL_PUSH_TTL_MS,
    });

    const decline = planNotificationAction(
      makeResponse({ type: CALL_PUSH_TYPE_RING, invite_id: 'inv1', room_key: 'rk1' }, { action: CALL_PUSH_ACTION_DECLINE }),
    );
    expect(decline).toEqual({
      kind: 'huddle_decline',
      inviteId: 'inv1',
      requiresAuth: true,
      requiresForeground: false,
      ttlMs: CALL_PUSH_TTL_MS,
    });
  });

  test('plans guest-waiting pushes with auth gate and TTL', () => {
    expect(
      planNotificationAction(makeResponse({ type: CALL_GUEST_WAITING_PUSH_TYPE, room_key: 'room-7' })),
    ).toEqual({
      kind: 'guest_waiting',
      roomKey: 'room-7',
      requiresAuth: true,
      requiresForeground: true,
      ttlMs: CALL_PUSH_TTL_MS,
    });
  });

  test('plans missed calls, aggregates, thread replies, sessions, and decisions', () => {
    expect(planNotificationAction(makeResponse({ type: CALL_PUSH_TYPE_MISSED })).kind).toBe('route');
    expect((planNotificationAction(makeResponse({ type: CALL_PUSH_TYPE_MISSED })) as any).route).toBe('/(tabs)/chat');

    expect((planNotificationAction(makeResponse({ type: 'aggregate', count: 5 })) as any).route).toBe('/(tabs)/notifications');

    expect(
      planNotificationAction(makeResponse({ channelId: 'ch1', threadRootId: 'root1', messageId: 'm9' })),
    ).toMatchObject({
      kind: 'route',
      route: '/chat/thread/root1?channel=ch1&m=m9',
    });

    expect(
      planNotificationAction(makeResponse({ type: 'session_idle', conversationId: 'jx7abc' })),
    ).toMatchObject({
      kind: 'route',
      route: '/session/jx7abc',
      conversationId: 'jx7abc',
    });

    expect(
      planNotificationAction(makeResponse({ type: 'decision_waiting', conversationId: 'jx7abc', link: '/decisions/sd-42' })),
    ).toMatchObject({
      kind: 'route',
      route: '/decisions/sd-42',
      conversationId: 'jx7abc',
    });
  });

  test('handles malformed percent-encoding in links without throwing', () => {
    const plan = planNotificationAction(makeResponse({ link: '/flows?item=%E0%A4%A', conversationId: 'jx7abc' }));
    expect(plan.kind).toBe('route');
  });
});

describe('canRunNotificationAction', () => {
  const readyEnv = {
    now: 10_000,
    receivedAt: 9_000,
    navReady: true,
    appActive: true,
    isAuthenticated: true,
    isLoading: false,
    inAuthGroup: false,
  };

  test('waits when navigation is not ready or app is still background/inactive', () => {
    const plan = planNotificationAction(makeResponse({ conversationId: 'jx7abc' }));
    expect(canRunNotificationAction(plan, { ...readyEnv, navReady: false })).toBe('wait');
    expect(canRunNotificationAction(plan, { ...readyEnv, appActive: false })).toBe('wait');
    expect(canRunNotificationAction(plan, readyEnv)).toBe('run');
  });

  test('allows local-first signed-in cold launch (isLoading=true, not in auth group) once nav & active', () => {
    const plan = planNotificationAction(makeResponse({ conversationId: 'jx7abc' }));
    expect(canRunNotificationAction(plan, { ...readyEnv, isAuthenticated: false, isLoading: true })).toBe('run');
  });

  test('waits when signed out or inside auth group so it never collides with login redirect', () => {
    const plan = planNotificationAction(makeResponse({ conversationId: 'jx7abc' }));
    expect(canRunNotificationAction(plan, { ...readyEnv, isAuthenticated: false, isLoading: false })).toBe('wait');
    expect(canRunNotificationAction(plan, { ...readyEnv, inAuthGroup: true })).toBe('wait');
  });

  test('lock-screen huddle decline runs in background once authenticated, and drops after TTL', () => {
    const decline = planNotificationAction(
      makeResponse({ type: CALL_PUSH_TYPE_RING, invite_id: 'inv1', room_key: 'rk1' }, { action: CALL_PUSH_ACTION_DECLINE }),
    );
    expect(canRunNotificationAction(decline, { ...readyEnv, navReady: false, appActive: false })).toBe('run');
    expect(canRunNotificationAction(decline, { ...readyEnv, isAuthenticated: false })).toBe('wait');
    expect(canRunNotificationAction(decline, { ...readyEnv, now: readyEnv.receivedAt + CALL_PUSH_TTL_MS + 1 })).toBe('drop');
  });
});

describe('chooseNotificationNav', () => {
  test('routes tab destinations through goToTab', () => {
    expect(chooseNotificationNav('/(tabs)/notifications', { pathname: '/session/a', segments: ['session', '[id]'] }))
      .toEqual({ kind: 'tab', route: '/(tabs)/notifications' });
  });

  test('pushes from inside tabs and replaces when already on a pushed screen', () => {
    expect(chooseNotificationNav('/session/b', { pathname: '/inbox', segments: ['(tabs)', 'inbox'] }))
      .toEqual({ kind: 'push', route: '/session/b' });
    expect(chooseNotificationNav('/session/b', { pathname: '/session/a', segments: ['session', '[id]'] }))
      .toEqual({ kind: 'replace', route: '/session/b' });
  });

  test('no-ops when already on the same screen without new query params, replaces when query changes', () => {
    expect(chooseNotificationNav('/session/a', { pathname: '/session/a', segments: ['session', '[id]'] }))
      .toEqual({ kind: 'noop' });
    expect(chooseNotificationNav('/session/a?message=m1', { pathname: '/session/a', segments: ['session', '[id]'] }))
      .toEqual({ kind: 'replace', route: '/session/a?message=m1' });
  });

  test('pushes instead of replacing the full-screen call modal', () => {
    expect(chooseNotificationNav('/session/b', { pathname: '/call', segments: ['call'] }))
      .toEqual({ kind: 'push', route: '/session/b' });
  });
});
