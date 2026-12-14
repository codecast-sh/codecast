// A priority its own session runs, on the phone (design doc pl-1202;
// ct-110189, ct-110988), drawn over host stand-ins for React Native: its goal
// line, one line led by its own flag (never the session's state, which a line
// of its own under it reads while the session is not listed), dashed with
// "No goal agreed yet" while none is written, opening the priority's screen, for its
// owner and a teammate alike; the priority screen's Goal section, condition
// by condition; and its Open session, only when a session runs it for the
// reader.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
const pushed: string[] = [];
mock.module('expo-router', () => ({ useRouter: () => ({ push: (to: string) => { pushed.push(to); } }) }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, useTheme: () => palette, themedStyles: (build: (t: unknown) => unknown) => build(palette) }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));
mock.module('@/components/marks/WebGlyph', () => ({ SvgGlyph: host('SvgGlyph') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));

let TestRenderer: typeof import('react-test-renderer');
let lines: typeof import('./PriorityGoalLine');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  lines = await import('./PriorityGoalLine');
}, 120_000);

const SESSION = 'conv-prises';
const DONE_WHEN = 'Changes deploy with no one watching';
beforeEach(() => { pushed.length = 0; });

const own = { short_id: 'pri-1', session_run: true, done_when: DONE_WHEN };
const session = (mark: string) => ({ id: SESSION, mark, href: `/conversation/${SESSION}` }) as any;
const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
function render(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r;
}
const byId = (root: import('react-test-renderer').ReactTestInstance, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
const press = (n: import('react-test-renderer').ReactTestInstance) => TestRenderer.act(() => { n.props.onPress(); });
/** Whether a drawn glyph's flag is dashed (web GoalGlyph's "no goal yet"). */
const dashed = (glyph: import('react-test-renderer').ReactTestInstance) => glyph.props.root.strokeDasharray != null;

describe('the goal line', () => {
  test('its goal on one line, led by its own flag, never a session mark, opening the priority\'s screen', () => {
    const r = render(<lines.PriorityGoalLine row={own} />);
    const [line] = byId(r.root, 'priorities-goal-line-pri-1');
    expect(textOf(line)).toBe(DONE_WHEN);
    expect(line.findByType('Text' as any).props.numberOfLines).toBe(1);
    const [glyph] = byId(r.root, 'priorities-goal');
    expect(dashed(glyph)).toBe(false);
    expect(line.findAllByType('SessionStatusMark' as any)).toHaveLength(0);
    press(line);
    expect(pushed).toEqual(['/priority/pri-1']);
  });

  test('with no goal written: No goal agreed yet beside the dashed flag, still opening the priority', () => {
    const r = render(<lines.PriorityGoalLine row={{ short_id: 'pri-1', session_run: true }} />);
    const [line] = byId(r.root, 'priorities-goal-line-pri-1');
    expect(textOf(line)).toBe('No goal agreed yet');
    expect(dashed(byId(r.root, 'priorities-no-goal')[0])).toBe(true);
    press(line);
    expect(pushed).toEqual(['/priority/pri-1']);
  });

  test('a priority no session runs draws nothing', () => {
    expect(render(<lines.PriorityGoalLine row={{ short_id: 'pri-2', done_when: DONE_WHEN }} />).toJSON()).toBeNull();
  });
});

describe("its own session's pinned state under the goal line", () => {
  const model = (state: string) => {
    const row = { ...own, _id: 'p1', title: 'Ship it', status: 'active', mine: true, session_id: SESSION, items: [{ kind: 'session', id: SESSION, short_id: 'jx7pris', title: 'Ship it', state, session_state: state, mine: true, last_active_at: Date.now() }] } as any;
    return { row, open: state === 'needs_you' ? [row.items[0]] : [], low: [], done: [], counts: [], session: session(state === 'needs_you' ? 'needs_you' : 'working') } as any;
  };
  test('reads the inbox card\'s line for it, opening the session; nothing while it is listed among the work or has no state', async () => {
    const { useInboxStore } = await import('@codecast/web/store/inboxStore');
    TestRenderer.act(() => { useInboxStore.setState((st: any) => ({ sessions: { ...st.sessions, [SESSION]: { _id: SESSION, message_count: 3, thread_state: 'Deploy is waiting on CI\nNext: merge at 3 PM', thread_state_at: Date.now(), thread_state_msg_count: 3 } } })); });
    try {
      const r = render(<lines.OwnSessionPin model={model('working')} />);
      const [line] = byId(r.root, 'priorities-own-pin-pri-1');
      expect(textOf(line)).toBe('Deploy is waiting on CI');
      press(line);
      expect(pushed).toEqual([`/session/${SESSION}`]);
      // Listed (it needs you), its own line carries the state.
      expect(render(<lines.OwnSessionPin model={model('needs_you')} />).toJSON()).toBeNull();
    } finally {
      TestRenderer.act(() => { useInboxStore.setState((st: any) => { const { [SESSION]: _gone, ...rest } = st.sessions; return { sessions: rest }; }); });
    }
    expect(render(<lines.OwnSessionPin model={model('working')} />).toJSON()).toBeNull();
  });
});

describe("the priority screen's Goal", () => {
  test('lists its conditions one by one', () => {
    const r = render(<lines.GoalSection goal="Deploys run unwatched; evals run nightly; and a red one says why" />);
    expect(byId(r.root, 'priority-goal-part').map(textOf)).toEqual(['Deploys run unwatched', 'evals run nightly', 'a red one says why']);
  });

  test('says No goal agreed yet while none is written', () => {
    const r = render(<lines.GoalSection goal={undefined} />);
    expect(textOf(byId(r.root, 'priority-goal-empty')[0])).toBe('No goal agreed yet');
    expect(byId(r.root, 'priority-goal-part')).toHaveLength(0);
  });
});

describe("the priority screen's Open session", () => {
  test('opens its session\'s native screen, its state beside the words', () => {
    const r = render(<lines.OpenSessionButton session={session('working')} />);
    const [button] = byId(r.root, 'priority-open-session');
    expect(textOf(button)).toBe('Open session');
    expect(button.findByType('SessionStatusMark' as any).props.status).toBe('working');
    press(button);
    expect(pushed).toEqual([`/session/${SESSION}`]);
  });

  test('is not there when no session runs it for the reader', () => {
    expect(render(<lines.OpenSessionButton />).toJSON()).toBeNull();
  });
});
