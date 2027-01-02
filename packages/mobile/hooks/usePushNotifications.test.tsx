// A push names the server that sent it (`data.server`, the stamp the server
// reported when it was added). The phone is bound to one server per run, so:
// a tap on another known server's push stashes the tap and switches to it, a
// tap on this server's opens here, and a stamped push no known server owns
// opens nothing. The foreground arrival of another server's push is not
// counted in this server's catch-up ring.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

(globalThis as Record<string, unknown>).__DEV__ = false;

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const A_STAMP = 'internal.a.test';
const B_STAMP = 'internal.b.test:3210';

const keychain = new Map<string, string>();
keychain.set('codecast.server_url', A);
const writeList = (servers: Array<Record<string, unknown>>, defaultStamp = 'convex.codecast.sh') =>
  keychain.set('codecast.servers', JSON.stringify({ v: 1, defaultNs: 'default', defaultStamp, servers }));
const bothStamped = () => writeList([
  { url: A, webOrigin: null, ns: 'a', stamp: A_STAMP },
  { url: B, webOrigin: 'https://app.b.example.com', ns: 'b', stamp: B_STAMP },
]);
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  getItem: (key: string) => keychain.get(key) ?? null,
  setItem: (key: string, value: string) => void keychain.set(key, value),
  deleteItemAsync: async (key: string) => void keychain.delete(key),
}));

mock.module('react-native', () => ({ Platform: { OS: 'ios' }, AppState: { addEventListener: () => ({ remove() {} }) }, DevSettings: { reload() {} } }));
mock.module('expo-device', () => ({ isDevice: false }));
mock.module('expo-constants', () => ({ default: { expoConfig: { extra: { eas: { projectId: 'p' } } } } }));

type Listener = (value: any) => void;
const live: { received: Listener | null; response: Listener | null } = { received: null, response: null };
const categories = new Map<string, any[]>();
mock.module('expo-notifications', () => ({
  setNotificationHandler: () => {},
  setNotificationCategoryAsync: async (id: string, actions: any[]) => void categories.set(id, actions),
  setNotificationChannelAsync: async () => {},
  getPermissionsAsync: async () => ({ status: 'granted' }),
  requestPermissionsAsync: async () => ({ status: 'granted' }),
  getExpoPushTokenAsync: async () => ({ data: 'token' }),
  getLastNotificationResponseAsync: async () => null,
  addNotificationReceivedListener: (fn: Listener) => { live.received = fn; return { remove() {} }; },
  addNotificationResponseReceivedListener: (fn: Listener) => { live.response = fn; return { remove() {} }; },
  AndroidImportance: { MAX: 5 },
}));

const router = { push: (_: unknown) => {} };
mock.module('expo-router', () => ({ useRouter: () => router }));
mock.module('convex/react', () => ({ useMutation: () => async () => {} }));
mock.module('@codecast/convex/convex/_generated/api', () => ({ api: { users: { storePushToken: 'users:storePushToken' } } }));
mock.module('@/lib/chatFocus', () => ({ chatPushIsOnScreen: () => false }));
const recorded: unknown[] = [];
mock.module('@/hooks/useNotificationCatchUp', () => ({ useNotificationCatchUp: () => ({ recordLivePush: (data: unknown) => void recorded.push(data) }) }));
mock.module('@/lib/calls/callManager', () => ({ acceptInvite: async () => {}, declineInvite: async () => {}, joinCall: async () => {} }));
const auth = { isAuthenticated: true };
mock.module('@/lib/auth', () => ({ useAuth: () => auth }));
mock.module('@/lib/foregroundResume', () => ({ catchUpConversation: async () => {} }));
const opened: unknown[] = [];
mock.module('@/lib/links', () => ({ openAppRoute: (_r: unknown, route: unknown) => void opened.push(route) }));
mock.module('@/lib/linkRoutes', () => ({ mobileNotificationRoute: (input: unknown) => input }));
mock.module('@/lib/tabNavigation', () => ({ goToTab: () => {} }));
mock.module('@/lib/devicePushToken', () => ({ setDevicePushToken: () => {} }));
const notices: string[] = [];
mock.module('@/lib/undoBar', () => ({ showNotice: (text: string) => void notices.push(text) }));
mock.module('@/lib/popups', () => ({ appAlert: () => {} }));
const switched: unknown[][] = [];
let refreshes = 0;
let refreshLearns: (() => void) | null = null;
mock.module('@/lib/serverSwitch', () => ({
  switchServer: async (...args: unknown[]) => void switched.push(args),
  refreshServerStamps: async () => { refreshes++; refreshLearns?.(); },
}));

let TestRenderer: typeof import('react-test-renderer');
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
});

beforeEach(() => {
  recorded.length = 0;
  opened.length = 0;
  notices.length = 0;
  switched.length = 0;
  refreshes = 0;
  refreshLearns = null;
  auth.isAuthenticated = true;
  keychain.delete('codecast.pending_push_tap');
  keychain.delete('codecast.handled_push_tap');
  bothStamped();
});

async function mount() {
  const { usePushNotifications } = await import('./usePushNotifications');
  function Probe() {
    usePushNotifications();
    return null;
  }
  let renderer!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { renderer = TestRenderer.create(<Probe />); });
  return renderer;
}

const response = (data: Record<string, unknown>, id = 'n-1') => ({
  actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
  notification: { request: { identifier: id, content: { data } } },
});
const tap = async (data: Record<string, unknown>, id?: string) => {
  await TestRenderer.act(async () => { live.response!(response(data, id)); });
};
const arrive = async (data: Record<string, unknown>) => {
  await TestRenderer.act(async () => { live.received!({ request: { identifier: 'n-x', content: { data } } }); });
};
const SESSION = { type: 'session_idle', conversationId: 'jx7abc' };

test('a tap on another known server\'s push stashes the tap and switches to that server', async () => {
  const renderer = await mount();
  await tap({ ...SESSION, server: B_STAMP });
  expect(switched).toEqual([[B, 'https://app.b.example.com']]);
  // The tap waits for the restart, naming the server it is for, and opens nothing here.
  expect(JSON.parse(keychain.get('codecast.pending_push_tap')!)).toMatchObject({ id: 'n-1', server: B_STAMP, data: SESSION });
  expect(opened).toEqual([]);
  expect(recorded).toEqual([]);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('the build\'s own server is switched to with no address, from a custom one', async () => {
  const renderer = await mount();
  await tap({ ...SESSION, server: 'convex.codecast.sh' });
  expect(switched).toEqual([[null, null]]);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('a tap on this server\'s own push opens here, and counts as delivered', async () => {
  const renderer = await mount();
  await tap({ ...SESSION, server: A_STAMP });
  expect(switched).toEqual([]);
  expect(recorded).toEqual([{ ...SESSION, server: A_STAMP }]);
  expect(opened).toHaveLength(1);
  // A push with no stamp (an older server) is this server's too.
  opened.length = 0;
  await tap(SESSION, 'n-2');
  expect(switched).toEqual([]);
  expect(opened).toHaveLength(1);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('this server is known by the stamp it reported, not by the address it was typed at', async () => {
  // A's push carries internal.a.test; the host typed for B is that very string.
  writeList([
    { url: A, webOrigin: null, ns: 'a', stamp: A_STAMP },
    { url: 'https://internal.a.test', webOrigin: null, ns: 'twin', stamp: 'internal.twin.test' },
  ]);
  const renderer = await mount();
  await tap({ ...SESSION, server: A_STAMP });
  expect(switched).toEqual([]);
  expect(opened).toHaveLength(1);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('a stamped push no known server owns opens nothing, and says whose it was', async () => {
  const renderer = await mount();
  await tap({ ...SESSION, server: 'stranger.example.org' });
  expect(switched).toEqual([]);
  expect(opened).toEqual([]);
  expect(recorded).toEqual([]);
  expect(refreshes).toBe(0);
  expect(notices).toEqual(['That notification is from stranger.example.org, which this phone does not know']);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('a server that never reported its stamp is asked once before its push is turned away', async () => {
  writeList([{ url: A, webOrigin: null, ns: 'a' }, { url: B, webOrigin: null, ns: 'b' }]);
  // Asking teaches the phone that B stamps its pushes as B_STAMP.
  refreshLearns = () => writeList([{ url: A, webOrigin: null, ns: 'a', stamp: A_STAMP }, { url: B, webOrigin: null, ns: 'b', stamp: B_STAMP }]);
  const renderer = await mount();
  await tap({ ...SESSION, server: B_STAMP });
  expect(refreshes).toBe(1);
  expect(switched).toEqual([[B, null]]);
  expect(notices).toEqual([]);
  // Still nobody's after asking: nothing opens.
  refreshLearns = null;
  writeList([{ url: A, webOrigin: null, ns: 'a' }, { url: B, webOrigin: null, ns: 'b' }]);
  switched.length = 0;
  await tap({ ...SESSION, server: 'stranger.example.org' }, 'n-2');
  expect(refreshes).toBe(2);
  expect(switched).toEqual([]);
  expect(opened).toEqual([]);
  expect(notices).toHaveLength(1);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('a push from another server arriving in the foreground is not counted in this server\'s catch-up', async () => {
  const renderer = await mount();
  await arrive({ ...SESSION, server: B_STAMP });
  await arrive({ ...SESSION, server: 'stranger.example.org' });
  expect(recorded).toEqual([]);
  await arrive({ ...SESSION, server: A_STAMP });
  await arrive(SESSION);
  expect(recorded).toEqual([{ ...SESSION, server: A_STAMP }, SESSION]);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('after the restart, the stashed tap for this server is finished once signed in', async () => {
  keychain.set('codecast.pending_push_tap', JSON.stringify({
    id: 'n-9', server: A_STAMP, at: Date.now(), actionIdentifier: 'default', data: { ...SESSION, server: A_STAMP },
  }));
  const renderer = await mount();
  expect(opened).toHaveLength(1);
  expect(keychain.has('codecast.pending_push_tap')).toBe(false);
  // The system delivers the same response again after the restart: not opened twice.
  await tap({ ...SESSION, server: A_STAMP }, 'n-9');
  expect(opened).toHaveLength(1);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('a number pressed on a decision\'s push opens its card with that answer waiting; a plain tap only opens it', async () => {
  const { heldPushPick, takePushPick } = await import('@/lib/pushPick');
  const { decisionPushAnswer } = await import('@codecast/shared/contracts/decisionPush');
  const renderer = await mount();
  const answer = decisionPushAnswer({ id: 'sd-1', question: 'Ship it?', options: [{ label: 'Ship' }, { label: 'No' }] });
  const data = { type: 'decision_waiting', link: '/decisions/sd-1', answer, server: A_STAMP };
  await tap(data);
  expect(opened).toMatchObject([{ link: '/decisions/sd-1' }]);
  expect(heldPushPick()).toBeNull();
  // Every button opens the app: a background press is lost when it is closed.
  const buttons = categories.get('decision_2')!;
  expect(buttons.map((b) => [b.buttonTitle, b.options.opensAppToForeground])).toEqual([['1', true], ['2', true]]);
  await TestRenderer.act(async () => { live.response!({ ...response(data, 'n-9'), actionIdentifier: buttons[1].identifier }); });
  expect(opened).toHaveLength(2);
  expect(takePushPick(['sd-1'])).toEqual({ ...answer, index: 1 });
  await TestRenderer.act(async () => { renderer.unmount(); });
});
