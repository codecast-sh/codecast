// Read new replies on the phone: the conversation screen's real runtime, the
// real rule and the real store, over a stand-in player (what plays is the
// player's own tests). What is asked here: which reply the screen hands the
// player, and when it does not.
import { afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from 'bun:test';

// A reply holds still a second and a half before it is read: these wait in real time.
setDefaultTimeout(30_000);
import React from 'react';

const host = (name: string) => name;
// The app's state, as the AppState module has it.
let app = 'active';
const appListeners = new Set<(s: string) => void>();
const setApp = (next: string) => {
  app = next;
  appListeners.forEach((l) => l(next));
};
mock.module('react-native', () => ({
  ActivityIndicator: host('ActivityIndicator'),
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
  AppState: {
    get currentState() {
      return app;
    },
    addEventListener: (_: string, l: (s: string) => void) => (appListeners.add(l), { remove: () => appListeners.delete(l) }),
  },
}));
let focus = true;
const focusListeners = new Set<() => void>();
const setFocus = (v: boolean) => {
  focus = v;
  focusListeners.forEach((l) => l());
};
const navigation = { isFocused: () => focus };
mock.module('@react-navigation/native', () => ({
  useIsFocused: () => React.useSyncExternalStore((l) => (focusListeners.add(l), () => focusListeners.delete(l)), () => focus),
  useNavigation: () => navigation,
}));
const realConvex = { ...(await import('convex/react')) };
mock.module('convex/react', () => ({ ...realConvex, useConvex: () => ({ id: 'client' }) }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = { textMuted: '#999', text: '#000', bgAlt: '#eee', border: '#ccc' };
mock.module('@/constants/Theme', () => ({
  Theme: palette,
  CHROME_FONT_CAP: 1.2,
  themedStyles: (build: (t: typeof palette) => Record<string, unknown>) => new Proxy({}, { get: (_t, key: string) => build(palette)[key] }),
  useTheme: () => palette,
}));
mock.module('@/lib/readAloud/composerRoom', () => ({ PILL_BUTTON: 32, PILL_MARGIN: 6, PILL_PADDING: 4, setPillShowing: () => {} }));
mock.module('@/lib/popups', () => ({ appAlert: (t: string) => void alerts.push(t) }));
mock.module('@/lib/calls/callManager', () => ({ subscribeCall: () => () => {} }));
mock.module('@/lib/recorder', () => ({ subscribeRecorder: (l: () => void) => (micListeners.add(l), () => micListeners.delete(l)) }));

// The stand-in player: records what it is asked, and plays until the test ends it.
const alerts: string[] = [];
const started: Array<{ conversationId: string; messageId: string; text: string }> = [];
const calls: string[] = [];
let state = { messageId: null as string | null, phase: 'idle', voice: null, error: null as string | null };
const stateListeners = new Set<() => void>();
const setState = (next: Partial<typeof state>) => {
  state = { ...state, ...next };
  stateListeners.forEach((l) => l());
};
let auto = false;
let busy: string | null = null;
/** How often the screen asked for a read that could not start: the rule should have waited. */
let refused = 0;
const micListeners = new Set<() => void>();
const setBusy = (next: string | null) => {
  busy = next;
  micListeners.forEach((l) => l());
};
mock.module('@/lib/readAloud/player', () => ({
  bindReadAloudConvex: () => () => {},
  handReadAloudOver: () => {},
  readAloudBusy: () => busy,
  readAloudIsAuto: () => auto && state.phase !== 'idle',
  readAloudState: () => state,
  startAutoReadAloud: (req: { conversationId: string; messageId: string; text: string }) => {
    if (busy || state.phase !== 'idle' || app !== 'active') {
      refused++;
      return false;
    }
    started.push(req);
    auto = true;
    setState({ messageId: req.messageId, phase: 'playing' });
    return true;
  },
  stopReadAloud: () => {
    calls.push('stop');
    setState({ messageId: null, phase: 'idle' });
  },
  stopReadAloudFor: () => {},
  subscribeReadAloud: (l: () => void) => (stateListeners.add(l), () => stateListeners.delete(l)),
}));

let TestRenderer: typeof import('react-test-renderer');
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;
let ReadAloudRuntime: typeof import('./ReadAloudRuntime').ReadAloudRuntime;
let cover: typeof import('@/lib/readAloud/cover');
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
  cover = await import('@/lib/readAloud/cover');
  ({ ReadAloudRuntime } = await import('./ReadAloudRuntime'));
});

const CONV = 'jx7readaloud'.padEnd(32, '0');
const mid = (n: number) => `kx7msg${String(n).padStart(3, '0')}`.padEnd(32, '0');
type Msg = { _id: string; role: string; timestamp: number; content?: string; tool_calls?: unknown[] };
const reply = (n: number, content: string, timestamp = Date.now()): Msg => ({ _id: mid(n), role: 'assistant', timestamp, content });
const HISTORY = reply(1, 'An answer from before.', Date.now() - 60 * 60_000);
type Turn = { agent_status?: string; has_pending?: boolean; awaiting_input?: boolean };
const AUTO = { read_aloud: 'on', read_aloud_replies: 'on' };

/** A row whose agent has been quiet for an hour is settled (a reply is read after it holds still); one that is at work, or just was, is live. */
const rowAge = (turn: Turn) => (Object.values(turn).some(Boolean) ? { updated_at: Date.now(), last_heartbeat: Date.now() } : { updated_at: Date.now() - 3_600_000 });
function seed(user: object, messages: Msg[], turn: Turn = {}) {
  useInboxStore.setState({
    currentUser: { _id: 'u1', ...user },
    messages: { [CONV]: messages },
    sessions: { [CONV]: { _id: CONV, message_count: messages.length, ...rowAge(turn), ...turn } },
  } as any);
}
const append = (...next: Msg[]) => TestRenderer.act(async () => useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [...(s.messages[CONV] ?? []), ...next] } })));
const setTurn = (turn: Turn) => TestRenderer.act(async () => useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], has_pending: false, awaiting_input: false, agent_status: undefined, ...turn } } })));
const settle = (ms: number) => TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(cond: () => boolean, label: string, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${label}`);
    await settle(50);
  }
}
const WHILE = 2_600;

const mounted: Array<{ unmount: () => void }> = [];
async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ReadAloudRuntime conversationId={CONV} />); });
  mounted.push(r);
  return r;
}

beforeEach(() => {
  app = 'active';
  focus = true;
  busy = null;
  refused = 0;
  auto = false;
  started.length = 0;
  calls.length = 0;
  alerts.length = 0;
  state = { messageId: null, phase: 'idle', voice: null, error: null };
});
afterEach(() => {
  for (const r of mounted.splice(0)) TestRenderer.act(() => r.unmount());
});

test('off by default: with Read aloud on and the new-replies switch off, a new reply is not read', async () => {
  seed({ read_aloud: 'on' }, [HISTORY]);
  await mount();
  await append(reply(2, 'Done, the tests pass.'));
  await settle(WHILE);
  expect(started).toEqual([]);
});

test('the new-replies switch alone, with Read aloud off, reads nothing', async () => {
  seed({ read_aloud_replies: 'on' }, [HISTORY]);
  await mount();
  await append(reply(2, 'Done, the tests pass.'));
  await settle(WHILE);
  expect(started).toEqual([]);
});

test('what the conversation held when the screen opened is never read', async () => {
  seed(AUTO, [HISTORY, reply(5, 'Written a moment ago, before it was opened.')]);
  await mount();
  await settle(WHILE);
  expect(started).toEqual([]);
});

test('a reply that finishes while the screen is in front is handed to the player once, as prose', async () => {
  seed(AUTO, [HISTORY]);
  await mount();
  await append(reply(2, 'Done, the tests pass.\n```\nrm -rf build\n```'));
  await until(() => started.length > 0, 'the reply is handed over');
  expect(started).toEqual([{ conversationId: CONV, messageId: mid(2), text: 'Done, the tests pass.' }]);
  await TestRenderer.act(async () => setState({ messageId: null, phase: 'idle' }));
  await settle(WHILE);
  expect(started.length).toBe(1);
  expect(alerts).toEqual([]);
});

test('what a turn says between its tool calls is not read: only its last reply, once the turn is over', async () => {
  seed(AUTO, [HISTORY], { agent_status: 'working' });
  await mount();
  await append(reply(2, 'Let me look at the tests first.'));
  await append(reply(3, 'Now the second file.'));
  await append(reply(4, 'All done, everything passes.'));
  await settle(WHILE);
  expect(started).toEqual([]);
  await setTurn({ agent_status: 'idle' });
  await until(() => started.length > 0, 'the answer is read');
  expect(started.map((s) => s.text)).toEqual(['All done, everything passes.']);
});

test('an interrupted turn that ended on a line with a tool call reads nothing, and the next answer is read', async () => {
  seed(AUTO, [HISTORY], { agent_status: 'working' });
  await mount();
  await append({ ...reply(2, 'Let me look at the config first.'), tool_calls: [{ id: 't1', name: 'Read', input: '{}' }] });
  await setTurn({ agent_status: 'idle' });
  await settle(5_500);
  expect(started).toEqual([]);
  await append(reply(3, 'It was the port.'));
  await until(() => started.length > 0, 'the answer is read');
  expect(started.map((s) => s.text)).toEqual(['It was the port.']);
});

test("a teammate's session is not read by itself, and one's own is", async () => {
  seed(AUTO, [HISTORY]);
  const owner = (user_id: string) => TestRenderer.act(async () => useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], user_id } } })));
  await owner('u2');
  await mount();
  await append(reply(2, 'Let me look at the config first.'));
  await settle(WHILE);
  await append(reply(3, 'Now the second file.'));
  await settle(WHILE);
  expect(started).toEqual([]);
  await owner('u1');
  await append(reply(4, 'All done.'));
  await until(() => started.length > 0, "one's own is read");
  expect(started.map((s) => s.text)).toEqual(['All done.']);
});

test('a read in progress is never cut: the newest reply waits for it, and only the newest', async () => {
  seed(AUTO, [HISTORY]);
  await mount();
  await TestRenderer.act(async () => setState({ messageId: 'pressed', phase: 'playing' }));
  await append(reply(2, 'First new reply.'));
  await settle(300);
  await append(reply(3, 'Second new reply.'));
  await settle(WHILE);
  expect(started).toEqual([]);
  await TestRenderer.act(async () => setState({ messageId: null, phase: 'idle' }));
  await until(() => started.length > 0, 'the newest waits its turn');
  expect(started.map((s) => s.text)).toEqual(['Second new reply.']);
});

test('the app in the background, or a screen under another one, reads nothing, and coming back starts nothing', async () => {
  seed(AUTO, [HISTORY]);
  await mount();
  await TestRenderer.act(async () => setApp('background'));
  await append(reply(2, 'Done while the app was away.'));
  await settle(WHILE);
  expect(started).toEqual([]);
  await TestRenderer.act(async () => setApp('active'));
  await settle(WHILE);
  expect(started).toEqual([]);
  await append(reply(4, 'Done while you watch.'));
  await until(() => started.length > 0, 'the next reply is read');
  await TestRenderer.act(async () => setState({ messageId: null, phase: 'idle' }));
  await TestRenderer.act(async () => setFocus(false));
  await append(reply(3, 'Said under another screen.'));
  await settle(WHILE);
  expect(started.length).toBe(1);
});

test('what finishes under a cover is not read, and the next reply is once it is gone', async () => {
  seed(AUTO, [HISTORY]);
  await mount();
  function Cover() {
    cover.useReadAloudCover(true);
    return null;
  }
  let c!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { c = TestRenderer.create(<Cover />); });
  await append(reply(2, 'Done, the tests pass.'));
  await settle(WHILE);
  expect(started).toEqual([]);
  await TestRenderer.act(async () => c.unmount());
  await settle(WHILE);
  expect(started).toEqual([]);
  await append(reply(3, 'And the build is green.'));
  await until(() => started.length > 0, 'the next reply is read');
  expect(started.map((s) => s.text)).toEqual(['And the build is green.']);
});

test('a call, a recording or dictation holds a reply back, and it is read once the microphone closes', async () => {
  seed(AUTO, [HISTORY]);
  await mount();
  await TestRenderer.act(async () => setBusy('Not while recording'));
  await append(reply(2, 'Done, the tests pass.'));
  await settle(WHILE);
  expect(started).toEqual([]);
  expect(refused).toBe(0);
  await TestRenderer.act(async () => setBusy(null));
  await until(() => started.length > 0, 'read once the microphone closes');
  expect(alerts).toEqual([]);
});

test('older rows that a history page or a reconnect brings in are not read', async () => {
  seed(AUTO, [HISTORY]);
  await mount();
  const older = reply(3, 'A much older reply from a page of history.', Date.now() - 3 * 3_600_000);
  await TestRenderer.act(async () => useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [older, ...s.messages[CONV]] } })));
  await append(reply(4, 'Another one that is hours old.', Date.now() - 2 * 3_600_000));
  await settle(WHILE);
  expect(started).toEqual([]);
});

test('switching the setting off ends a read of a new reply, and a read someone pressed is left alone', async () => {
  seed(AUTO, [HISTORY]);
  await mount();
  await append(reply(2, 'Done, the tests pass.'));
  await until(() => started.length > 0, 'the reply is read');
  calls.length = 0;
  await TestRenderer.act(async () => useInboxStore.setState({ currentUser: { _id: 'u1', read_aloud: 'on' } } as any));
  expect(calls).toContain('stop');
  // A read that was pressed is not one of these.
  auto = false;
  await TestRenderer.act(async () => setState({ messageId: 'pressed', phase: 'playing' }));
  await TestRenderer.act(async () => useInboxStore.setState({ currentUser: { _id: 'u1', read_aloud: 'on', read_aloud_replies: 'on' } } as any));
  calls.length = 0;
  await TestRenderer.act(async () => useInboxStore.setState({ currentUser: { _id: 'u1', read_aloud: 'on' } } as any));
  expect(calls).not.toContain('stop');
});
