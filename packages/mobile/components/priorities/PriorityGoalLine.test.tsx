// A priority its own session runs, on the phone (design doc pl-1202;
// ct-110189, ct-110988, ct-120892), drawn over host stand-ins for React Native: its goal
// line, one line led by its own flag (never the session's state), dashed with
// "No goal agreed yet" while none is written, opening the priority's screen, for its
// owner and a teammate alike, saying the goal's brief when one is written and
// the done condition otherwise; an evaluating one's filled flag and check time;
// the list's Evaluating section; the priority screen's Goal section, condition
// by condition; and its Go to orchestrator session, only when a session runs it for the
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
const opened: any[] = [];
mock.module('@/lib/compose', () => ({ openCompose: (...args: unknown[]) => { opened.push(args); } }));
let onlyHosted = false;
mock.module('../../../web/hooks/usePinnedAgents', () => ({ useOnlyHostedAgent: () => onlyHosted }));
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));
mock.module('@/components/marks/WebGlyph', () => ({ SvgGlyph: host('SvgGlyph') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
// The composer drafts Discuss writes, keyed by session: the store's getDraft/setDraft over a plain map.
const drafts: Record<string, Record<string, any>> = {};
/** The drafts written as kept ones (no `seed`), which the store syncs to every device. */
const kept: Record<string, Record<string, any>> = {};
mock.module('@codecast/web/store/inboxStore', () => ({
  useInboxStore: { getState: () => ({
    getDraft: (id: string) => drafts[id],
    setDraft: (id: string, fields: Record<string, any>, opts?: { seed?: boolean }) => { drafts[id] = fields; if (!opts?.seed) kept[id] = fields; },
  }) },
}));

let TestRenderer: typeof import('react-test-renderer');
let lines: typeof import('./PriorityGoalLine');
let evaluating: typeof import('./EvaluatingSection');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  lines = await import('./PriorityGoalLine');
  evaluating = await import('./EvaluatingSection');
}, 120_000);

const SESSION = 'conv-prises';
const DONE_WHEN = 'Changes deploy with no one watching';
const DAY = 86_400_000;
beforeEach(() => { pushed.length = 0; opened.length = 0; onlyHosted = false; });

const own = { short_id: 'pri-1', mine: true, status: 'active' as const, session_run: true, session_id: SESSION, done_when: DONE_WHEN };
/** One of the owner's with no orchestrator ever started. */
const fresh = { short_id: 'pri-2', mine: true, status: 'active' as const };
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
    const r = render(<lines.PriorityGoalLine row={{ ...own, done_when: undefined }} />);
    const [line] = byId(r.root, 'priorities-goal-line-pri-1');
    expect(textOf(line)).toBe('No goal agreed yet');
    expect(dashed(byId(r.root, 'priorities-no-goal')[0])).toBe(true);
    press(line);
    expect(pushed).toEqual(['/priority/pri-1']);
  });

  test("says the goal's brief when its session wrote one, the full condition staying on the priority's screen", () => {
    const r = render(<lines.PriorityGoalLine row={{ ...own, goal_brief: '  Deploys run unwatched  ' }} />);
    expect(textOf(byId(r.root, 'priorities-goal-text')[0])).toBe('Deploys run unwatched');
    expect(byId(r.root, 'priorities-goal')).toHaveLength(1);
  });

  test('an empty brief falls back to the done condition', () => {
    const r = render(<lines.PriorityGoalLine row={{ ...own, goal_brief: '   ' }} />);
    expect(textOf(byId(r.root, 'priorities-goal-text')[0])).toBe(DONE_WHEN);
  });

  test('an active priority shows no check time, even with one set', () => {
    const r = render(<lines.PriorityGoalLine row={{ ...own, status: 'active', check_at: Date.now() + DAY }} />);
    expect(byId(r.root, 'priorities-check-at')).toHaveLength(0);
    expect(byId(r.root, 'priorities-evaluating')).toHaveLength(0);
  });

  test('an evaluating one wears its flag filled and says when its session next checks', () => {
    const r = render(<lines.PriorityGoalLine row={{ ...own, goal_brief: 'Deploys run unwatched', status: 'evaluating', check_at: Date.now() + 2 * DAY + 60_000 }} />);
    const [flag] = byId(r.root, 'priorities-evaluating');
    expect(flag.props.root.fill).toBe('currentColor');
    expect(dashed(flag)).toBe(false);
    // Web's flag, never the hourglass the Evaluating header keeps.
    expect(flag.props.nodes).toEqual(byId(render(<lines.PriorityGoalLine row={own} />).root, 'priorities-goal')[0].props.nodes);
    expect(byId(r.root, 'priorities-goal')).toHaveLength(0);
    expect(textOf(byId(r.root, 'priorities-check-at')[0])).toBe('in 2d');
    expect(textOf(byId(r.root, 'priorities-goal-text')[0])).toBe('Deploys run unwatched');
  });

  test('a check time that has passed reads "check due"; none set shows nothing at the end', () => {
    const due = render(<lines.PriorityGoalLine row={{ ...own, status: 'evaluating', check_at: Date.now() - 1 }} />);
    expect(textOf(byId(due.root, 'priorities-check-at')[0])).toBe('check due');
    const unset = render(<lines.PriorityGoalLine row={{ ...own, status: 'evaluating', check_at: null }} />);
    expect(byId(unset.root, 'priorities-evaluating')).toHaveLength(1);
    expect(byId(unset.root, 'priorities-check-at')).toHaveLength(0);
  });

  test('none started and no goal: its owner reads Start orchestrator, which opens the new session sheet on it and starts nothing', () => {
    const [line] = byId(render(<lines.PriorityGoalLine row={fresh} />).root, 'priorities-start-orchestrator-pri-2');
    expect(textOf(line)).toBe('Start orchestrator');
    expect(line.findByType('Feather' as any).props.name).toBe('edit');
    press(line);
    expect(opened).toEqual([[null, [], { priority: 'pri-2', orchestrator: true }]]);
    expect(pushed).toEqual([]);
  });

  test('none started, with a goal kept: the goal, and Start orchestrator at its end', () => {
    const r = render(<lines.PriorityGoalLine row={{ ...fresh, done_when: DONE_WHEN }} />);
    expect(textOf(byId(r.root, 'priorities-goal-line-pri-2')[0])).toBe(DONE_WHEN);
    const [start] = byId(r.root, 'priorities-start-orchestrator-pri-2');
    expect([start.props.accessibilityLabel, start.findByType('Feather' as any).props.name]).toEqual(['Start orchestrator', 'edit']);
    press(start);
    expect(opened).toEqual([[null, [], { priority: 'pri-2', orchestrator: true }]]);
    expect(pushed).toEqual([]);
  });

  test('with an orchestrator, running or closed, goal or none: its owner has Discuss with orchestrator at the end, opening its session', () => {
    for (const row of [own, { ...own, done_when: undefined }, { ...own, session_run: undefined }]) {
      pushed.length = 0;
      delete drafts[SESSION];
      const r = render(<lines.PriorityGoalLine row={row} session={session('idle')} />);
      const [discuss] = byId(r.root, 'priorities-discuss-pri-1');
      expect([discuss.props.accessibilityLabel, discuss.findByType('Feather' as any).props.name]).toEqual(['Discuss with orchestrator', 'message-square']);
      expect(byId(r.root, 'priorities-start-orchestrator-pri-1')).toHaveLength(0);
      press(discuss);
      expect(pushed).toEqual([`/session/${SESSION}`]);
      expect(drafts[SESSION]?.draft_message).toBe(row.done_when ? 'About the goal: ' : "Let's agree on a goal: ");
      expect(kept[SESSION]).toBeUndefined();
    }
  });

  test("a teammate's line has no icon", () => {
    const r = render(<lines.PriorityGoalLine row={{ ...own, mine: false }} session={session('idle')} />);
    expect(byId(r.root, 'priorities-goal-line-pri-1')).toHaveLength(1);
    expect(r.root.findAllByType('Feather' as any)).toHaveLength(0);
  });

  test('a closed one keeps its line, and is never offered a start', () => {
    const closed = { ...own, session_run: undefined, done_when: undefined };
    expect(textOf(byId(render(<lines.PriorityGoalLine row={closed} />).root, 'priorities-goal-line-pri-1')[0])).toBe('No goal agreed yet');
    expect(render(<lines.StartOrchestratorButton row={closed} />).toJSON()).toBeNull();
  });

  test("a teammate's, a done one, and an account with no machine to run it draw nothing", () => {
    expect(render(<lines.PriorityGoalLine row={{ ...fresh, mine: false }} />).toJSON()).toBeNull();
    expect(render(<lines.PriorityGoalLine row={{ ...fresh, status: 'done' }} />).toJSON()).toBeNull();
    onlyHosted = true;
    expect(render(<lines.PriorityGoalLine row={fresh} />).toJSON()).toBeNull();
  });
});

describe('the Evaluating section', () => {
  const rows = [{ short_id: 'pri-3', title: 'Three' }, { short_id: 'pri-4', title: 'Four' }] as any[];
  test('its header and count, then each row as the list draws it', () => {
    const r = render(<evaluating.EvaluatingSection rows={rows} block={(row) => <React.Fragment key={row.short_id}>{React.createElement('Row' as any, { testID: `row-${row.short_id}` })}</React.Fragment>} />);
    expect(byId(r.root, 'priorities-evaluating')).toHaveLength(1);
    expect(textOf(byId(r.root, 'priorities-evaluating-count')[0])).toBe('2');
    expect(r.root.findAll((n) => n.props.testID?.startsWith?.('row-') && typeof n.type === 'string').map((n) => n.props.testID)).toEqual(['row-pri-3', 'row-pri-4']);
  });

  test('is not there while none is evaluating', () => {
    expect(render(<evaluating.EvaluatingSection rows={[]} block={() => null} />).toJSON()).toBeNull();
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

  test("its heading's flag is filled while its session evaluates the goal, and outlined otherwise", () => {
    const [flag] = byId(render(<lines.GoalSection goal="Deploys run unwatched" evaluating />).root, 'priority-goal-evaluating');
    expect(flag.props.root.fill).toBe('currentColor');
    expect(byId(render(<lines.GoalSection goal="Deploys run unwatched" />).root, 'priority-goal-evaluating')).toHaveLength(0);
  });
});

describe("the priority screen's Start orchestrator", () => {
  test('is there for its owner while none was started, a goal kept or not, and opens the sheet on it', () => {
    const [button] = byId(render(<lines.StartOrchestratorButton row={fresh} />).root, 'priority-start-orchestrator');
    expect(textOf(button)).toBe('Start orchestrator');
    press(button);
    expect(opened).toEqual([[null, [], { priority: 'pri-2', orchestrator: true }]]);
    expect(render(<lines.StartOrchestratorButton row={{ ...fresh, mine: false }} />).toJSON()).toBeNull();
  });
});

describe("the priority screen's Go to orchestrator session", () => {
  test('opens its session\'s native screen, its state beside the words', () => {
    const r = render(<lines.OpenSessionButton session={session('working')} />);
    const [button] = byId(r.root, 'priority-open-session');
    expect(textOf(button)).toBe('Go to orchestrator session');
    expect(button.findByType('SessionStatusMark' as any).props.status).toBe('working');
    press(button);
    expect(pushed).toEqual([`/session/${SESSION}`]);
  });

  test('is not there when no session runs it for the reader', () => {
    expect(render(<lines.OpenSessionButton />).toJSON()).toBeNull();
  });
});

describe("the priority screen's Discuss with orchestrator", () => {
  beforeEach(() => { for (const map of [drafts, kept]) for (const k of Object.keys(map)) delete map[k]; });

  test('opens its session with the composer started on the goal, nothing sent, as display state no other device sees', () => {
    const r = render(<lines.DiscussButton session={session('idle')} goal />);
    const [button] = byId(r.root, 'priority-discuss');
    expect(textOf(button)).toBe('Discuss with orchestrator');
    press(button);
    expect(drafts[SESSION]?.draft_message).toBe('About the goal: ');
    expect(kept[SESSION]).toBeUndefined();
    expect(pushed).toEqual([`/session/${SESSION}`]);
  });

  test('a second press, back without typing, adds nothing', () => {
    const r = render(<lines.DiscussButton session={session('idle')} goal />);
    press(byId(r.root, 'priority-discuss')[0]);
    press(byId(r.root, 'priority-discuss')[0]);
    expect(drafts[SESSION]?.draft_message).toBe('About the goal: ');
  });

  test('with no goal yet, starts on agreeing one, after the draft the session already held', () => {
    drafts[SESSION] = { draft_message: 'half a thought' };
    press(byId(render(<lines.DiscussButton session={session('idle')} goal={false} />).root, 'priority-discuss')[0]);
    expect(drafts[SESSION]?.draft_message).toBe("half a thought\n\nLet's agree on a goal: ");
  });

  test('writes the draft to the session the tap opens, when a live verdict moved on from the row\'s own', () => {
    press(byId(render(<lines.DiscussButton session={{ id: SESSION, mark: 'working', href: '/conversation/conv-next' } as any} goal />).root, 'priority-discuss')[0]);
    expect(drafts['conv-next']?.draft_message).toBe('About the goal: ');
    expect(drafts[SESSION]).toBeUndefined();
    expect(pushed).toEqual(['/session/conv-next']);
  });

  test('is not there when no session runs it for the reader', () => {
    expect(render(<lines.DiscussButton goal />).toJSON()).toBeNull();
  });
});
