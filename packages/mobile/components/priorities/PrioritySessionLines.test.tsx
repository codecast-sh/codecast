// A priority its own session runs, on the phone (design doc pl-1202, Approved
// look; ct-110189), drawn over host stand-ins for React Native: its open card
// line, yellow, opening the decision's screen, only while it has one; its done
// line, led by the session's state while it has one to show and by the flag
// while it sleeps, opening the session's native screen; a teammate's done
// line led by the flag, opening nothing; and the priority screen's Open
// session, only when a session runs it for the reader.
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
const pushed: string[] = [];
mock.module('expo-router', () => ({ useRouter: () => ({ push: (to: string) => { pushed.push(to); } }) }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, useTheme: () => palette, themedStyles: (build: (t: unknown) => unknown) => build(palette) }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark'), TaskStatusMark: host('TaskStatusMark') }));

let TestRenderer: typeof import('react-test-renderer');
let lines: typeof import('./PrioritySessionLines');
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  lines = await import('./PrioritySessionLines');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
}, 120_000);

const SESSION = 'conv-prises';
const DONE_WHEN = 'Changes deploy with no one watching';
const CARD = { _id: 'dec1', short_id: 'dc-1', conversation_id: SESSION, question: 'Split it: shipping first, broker requests next?', options: [], status: 'pending', created_at: 1 };
const setCards = (cards: unknown[]) => TestRenderer.act(() => { useInboxStore.setState({ sessionDecisions: Object.fromEntries(cards.map((c: any) => [c._id, c])) } as any); });
beforeEach(() => { pushed.length = 0; });
afterEach(() => setCards([]));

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

describe("its owner's row", () => {
  test('its open card sits first, in yellow, and opens the decision; with none, no card line', () => {
    const r = render(<lines.PrioritySessionLines row={own} session={session('dormant')} />);
    expect(byId(r.root, 'priorities-session-card-dc-1')).toHaveLength(0);
    setCards([CARD, { ...CARD, _id: 'dec0', short_id: 'dc-0', question: 'An answered one', status: 'answered', created_at: 2 }]);
    const [card] = byId(r.root, 'priorities-session-card-dc-1');
    expect(textOf(card)).toBe(CARD.question);
    expect(JSON.stringify(card.findByType('Text' as any).props.style)).toContain('color:yellow');
    // The card line, then the done line.
    const wrap = byId(r.root, 'priorities-session-lines-pri-1')[0];
    const order = wrap.findAll((n) => typeof n.type === 'string' && /^priorities-(session-card|done-line)-/.test(String(n.props.testID))).map((n) => n.props.testID);
    expect(order).toEqual(['priorities-session-card-dc-1', 'priorities-done-line-pri-1']);
    press(card);
    expect(pushed).toEqual(['/decisions/dec1']);
    // A pass's priority card sitting in the session is not its card; nor is another session's.
    setCards([{ ...CARD, priority_card: { changes: [] } }, { ...CARD, _id: 'dec2', short_id: 'dc-2', conversation_id: 'conv-other' }]);
    expect(r.root.findAll((n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('priorities-session-card-'))).toHaveLength(0);
  });

  test("its done line is led by the session's state while it shows one, and opens the session's screen", () => {
    const r = render(<lines.PrioritySessionLines row={own} session={session('needs_you')} />);
    const [done] = byId(r.root, 'priorities-done-line-pri-1');
    expect(textOf(done)).toBe(DONE_WHEN);
    expect(done.type).toBe('TouchableOpacity');
    expect(done.findByType('SessionStatusMark' as any).props.status).toBe('needs_you');
    press(done);
    expect(pushed).toEqual([`/session/${SESSION}`]);
  });

  test('before a goal is agreed, its done line says so, dim, and opens the session to agree one', () => {
    const r = render(<lines.PrioritySessionLines row={{ short_id: 'pri-1', session_run: true }} session={session('dormant')} />);
    const [done] = byId(r.root, 'priorities-done-line-pri-1');
    expect(textOf(done)).toBe('No goal agreed yet');
    expect(JSON.stringify(done.findByType('Text' as any).props.style)).toContain('color:textDim');
    press(done);
    expect(pushed).toEqual([`/session/${SESSION}`]);
  });

  test('while its session sleeps, the flag leads it (never the work\'s moon), muted, and it still opens the session', () => {
    const r = render(<lines.PrioritySessionLines row={own} session={session('dormant')} />);
    const [done] = byId(r.root, 'priorities-done-line-pri-1');
    expect(done.findAllByType('SessionStatusMark' as any)).toHaveLength(0);
    expect(done.findByType('Feather' as any).props.name).toBe('flag');
    expect(JSON.stringify(done.findByType('Text' as any).props.style)).toContain('color:textMuted');
    press(done);
    expect(pushed).toEqual([`/session/${SESSION}`]);
  });
});

describe("anyone else's row", () => {
  test('a teammate reads the done condition led by the flag, opening nothing, and no card', () => {
    setCards([CARD]);
    const r = render(<lines.PrioritySessionLines row={own} />);
    const [done] = byId(r.root, 'priorities-done-line-pri-1');
    expect(done.type).toBe('View');
    expect(done.findByType('Feather' as any).props.name).toBe('flag');
    expect(r.root.findAll((n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('priorities-session-card-'))).toHaveLength(0);
  });

  test('a priority no session runs draws nothing', () => {
    const r = render(<lines.PrioritySessionLines row={{ short_id: 'pri-2', done_when: DONE_WHEN }} session={session('working')} />);
    expect(r.toJSON()).toBeNull();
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
