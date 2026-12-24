// The phone's plan card, mounted over host stand-ins for React Native and driven
// against the real store. Proves: a waiting plan offers its three answers and one
// tap sends the payload the web sends; Request changes sends exactly this plan's
// notes, once, and they leave the batch while an ordinary message's comment stays;
// an older plan, an answered one, one the viewer cannot answer, and one the
// transcript answered offer no buttons; answered, it folds to a line that opens.
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette }));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'l', Medium: 'm' } }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('Icon') }));
const sheets: Array<Array<{ label: string }>> = [];
mock.module('@/lib/popups', () => ({ showActionSheet: (_t: unknown, items: Array<{ label: string }>) => { sheets.push(items); }, appAlert: () => {} }));
// The markdown body and its fold are drawn elsewhere; here they are the plan's own text.
// What a block's long press reaches is what the real renderer reaches: the context the card provides.
const { useMessageLongPress } = await import('@/components/MessageLongPress');
let blockPress: ReturnType<typeof useMessageLongPress> = null;
mock.module('@/components/MarkdownRenderer', () => ({
  MarkdownContent: ({ text }: { text: string }) => { blockPress = useMessageLongPress(); return React.createElement('Text', { testID: 'plan-text' }, text); },
}));
mock.module('@/components/CollapsibleBody', () => ({ CollapsibleBody: ({ children }: { children: React.ReactNode }) => React.createElement('View', { testID: 'fold' }, children) }));
mock.module('@/components/comments/CommentBubble', () => {
  const ctx = React.createContext<unknown>(null);
  return { CommentAnchorContext: ctx };
});
mock.module('@/components/comments/messageComments', () => ({
  unitCommentItem: (conversationId: string, messageId: string) => ({ label: `comment on ${conversationId}/${messageId}`, onPress: () => {} }),
}));

const PLAN = '## Retry webhooks\n\n1. Queue\n2. Worker';
const CONV = 'k57conversation';
const callOf = (id: string, plan = PLAN) => ({ id, name: 'ExitPlanMode', input: JSON.stringify({ plan }) });

let TestRenderer: typeof import('react-test-renderer');
let PlanModeCard: typeof import('./PlanModeCard').PlanModeCard;
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;
const sends: string[] = [];

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
  ({ PlanModeCard } = await import('./PlanModeCard'));
});

let n = 0;
beforeEach(() => {
  sends.length = 0;
  sheets.length = 0;
  blockPress = null;
  useInboxStore.setState({
    messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [callOf('call-new')] }] },
    reviewComments: {},
    addOptimisticMessage: (_c: string, content: string) => { sends.push(content); return `client-${++n}`; },
    sendMessageWhenReady: () => {},
  } as never);
});
// A card left mounted keeps reacting to the store (a passed plan clears its notes).
const mounted: import('react-test-renderer').ReactTestRenderer[] = [];
afterEach(() => { mounted.splice(0).forEach((r) => TestRenderer.act(() => r.unmount())); useInboxStore.setState({ reviewComments: {} } as never); });

type Props = Partial<React.ComponentProps<typeof import('./PlanModeCard').PlanModeCard>>;
let id = 0;
function render(props: Props = {}) {
  const tool = props.tool ?? callOf('call-new');
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => {
    r = TestRenderer.create(<PlanModeCard tool={tool} conversationId={CONV} messageId="m1" noteBatchId={CONV} canAnswer {...props} />);
  });
  mounted.push(r);
  return r;
}
const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const buttons = (r: import('react-test-renderer').ReactTestRenderer) => r.root.findAll((n) => n.type === 'Pressable');
const press = (b: import('react-test-renderer').ReactTestInstance) => TestRenderer.act(() => { b.props.onPress(); });
const labels = (r: import('react-test-renderer').ReactTestRenderer) => buttons(r).map((b) => textOf(b));
const note = (idn: string, body: string, messageId = 'm1#plan') => ({ id: idn, messageId, blockIndex: 0, quote: `quote ${idn}`, body, createdAt: 1 });
// A distinct tool-call id per test: the sent memory is per call, as it is per card on screen.
const fresh = () => ({ ...callOf(`call-${++id}`) });
const withNewest = (tool: { id: string }) => useInboxStore.setState({ messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }] } } as never);

describe('PlanModeCard', () => {
  test('a waiting plan shows its text, with its title said once, and three answers; Request changes starts disabled', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    expect(textOf(r.root.findAll((x) => x.props.accessibilityRole === 'header')[0])).toBe('Plan');
    expect(textOf(r.root.findByProps({ testID: 'plan-text' }))).toBe(PLAN);
    expect(labels(r)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes']);
    expect(buttons(r)[2].props.disabled).toBe(true);
  });

  test('one tap on Start sends the web\'s payload once, and the card folds', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    press(buttons(r)[0]);
    expect(sends).toEqual(['{"__cc_poll":true,"keys":["1"],"display":"Start (clear context)"}']);
    expect(buttons(r).map((b) => textOf(b))[0]).toContain('Retry webhooks');
    expect(textOf(r.root)).toContain('Start, clear context');
    // A second render of the same call (a remount) offers nothing to press again.
    const again = render({ tool });
    expect(labels(again).some((l) => l.startsWith('Start'))).toBe(false);
    expect(sends).toHaveLength(1);
  });

  test('two quick taps before the card redraws send one answer', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    const [clear, keep] = buttons(r);
    TestRenderer.act(() => { clear.props.onPress(); keep.props.onPress(); clear.props.onPress(); });
    expect(sends).toHaveLength(1);
  });

  test('keep context presses 3', () => {
    const tool = fresh(); withNewest(tool);
    press(buttons(render({ tool }))[1]);
    expect(JSON.parse(sends[0]).keys).toEqual(['3']);
  });

  test('Request changes counts the notes, sends exactly this plan\'s, once, and leaves other comments', () => {
    const tool = fresh(); withNewest(tool);
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'too vague'), note('p2', 'add tests'), note('b1', 'about the prose', 'm1'), note('q1', 'another plan', 'm9#plan')] } } as never);
    const r = render({ tool });
    expect(labels(r)[2]).toBe('Request changes · 2');
    expect(buttons(r)[2].props.disabled).toBe(false);
    press(buttons(r)[2]);
    const sent = JSON.parse(sends[0]);
    expect(sent.keys).toEqual(['4']);
    expect(sent.text).toContain('The plan was NOT approved');
    expect(sent.text).toContain('too vague');
    expect(sent.text).toContain('add tests');
    expect(sent.text).not.toContain('about the prose');
    expect(sent.text).not.toContain('another plan');
    expect(useInboxStore.getState().reviewComments[CONV]?.map((c) => c.id)).toEqual(['b1', 'q1']);
    expect(sends).toHaveLength(1);
  });

  test('a long press on a block offers a note under the plan\'s own key', () => {
    const tool = fresh(); withNewest(tool);
    render({ tool });
    expect(typeof blockPress).toBe('function');
    blockPress!([], { index: 0, kind: 'paragraph', text: 'Queue' } as never);
    expect(sheets[0][0].label).toBe(`comment on ${CONV}/m1#plan`);
  });

  test('an older plan with no result offers no buttons (the session moved past it)', () => {
    const tool = fresh();
    useInboxStore.setState({ messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }, { _id: 'm2', role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'later', name: 'ExitPlanMode', input: '{}' }] }] } } as never);
    const r = render({ tool });
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
    expect(sends).toHaveLength(0);
    expect(blockPress).toBeNull();
  });

  test('a plan the session moved past takes its notes out of the batch', () => {
    const tool = fresh();
    useInboxStore.setState({
      messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }, { _id: 'm2', role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'later', name: 'ExitPlanMode', input: '{}' }] }] },
      reviewComments: { [CONV]: [note('p1', 'late'), note('b1', 'keep me', 'm1')] },
    } as never);
    render({ tool });
    expect(useInboxStore.getState().reviewComments[CONV]?.map((c) => c.id)).toEqual(['b1']);
  });

  test('a question the agent asked after the plan closes the plan\'s answers', () => {
    const tool = fresh();
    useInboxStore.setState({ messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }, { _id: 'm2', role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'ask', name: 'AskUserQuestion', input: '{}' }] }] } } as never);
    expect(labels(render({ tool })).some((l) => l.startsWith('Start'))).toBe(false);
  });

  test('a plan the store\'s transcript does not hold offers no answers and keeps its notes', () => {
    const tool = fresh();
    useInboxStore.setState({ messages: { [CONV]: [{ _id: 'm9', role: 'assistant', content: 'later', timestamp: 9 }] }, reviewComments: { [CONV]: [note('p1', 'keep me')] } } as never);
    expect(labels(render({ tool })).some((l) => l.startsWith('Start'))).toBe(false);
    expect(useInboxStore.getState().reviewComments[CONV]?.map((c) => c.id)).toEqual(['p1']);
  });

  test('an answer in one session leaves the same plan in its fork open', () => {
    const tool = fresh(); withNewest(tool);
    press(buttons(render({ tool }))[1]);
    useInboxStore.setState({ messages: { fork: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }] } } as never);
    expect(labels(render({ tool, conversationId: 'fork', noteBatchId: 'fork' }))[0]).toBe('Start, clear context');
  });

  test('a plan with no text says so beside its answers', () => {
    const tool = { ...fresh(), input: '{' }; withNewest(tool);
    const r = render({ tool });
    expect(textOf(r.root)).toContain('No plan text');
    expect(labels(r)).toHaveLength(3);
  });

  test('a plan the transcript answered folds to its outcome, and opens to the text', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool, result: { content: 'User has approved your plan.' } });
    expect(labels(r)).toHaveLength(1);
    expect(textOf(buttons(r)[0])).toContain('User has approved your plan.');
    expect(r.root.findAllByProps({ testID: 'plan-text' })).toHaveLength(0);
    press(buttons(r)[0]);
    expect(textOf(r.root.findByProps({ testID: 'plan-text' }))).toBe(PLAN);
    // Opened again it is only text to read: no block takes a note.
    expect(blockPress).toBeNull();
  });

  test('a viewer who cannot answer the session gets no buttons and no quoting', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool, canAnswer: false, noteBatchId: undefined });
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
    expect(blockPress).toBeNull();
  });

  test('a plan answered elsewhere takes its notes out of the batch', () => {
    const tool = fresh(); withNewest(tool);
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'late'), note('b1', 'keep me', 'm1')] } } as never);
    render({ tool, result: { content: 'ok' } });
    expect(useInboxStore.getState().reviewComments[CONV]?.map((c) => c.id)).toEqual(['b1']);
  });

  test('entering plan mode is a quiet row with no buttons', () => {
    const r = render({ tool: { id: 'enter-1', name: 'EnterPlanMode', input: '{}' } });
    expect(textOf(r.root)).toBe('Entered plan mode');
    expect(buttons(r)).toHaveLength(0);
  });
});
