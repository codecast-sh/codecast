// The phone's plan card, mounted over host stand-ins for React Native and driven
// against the real store. Proves: a waiting plan offers its three answers and one
// tap sends the payload the web sends; Request changes sends exactly this plan's
// notes, once, and they leave the batch while an ordinary message's comment stays;
// an older plan, an answered one, one the viewer cannot answer, and one the
// transcript answered offer no buttons; answered, it folds to a line that opens.
// A note is never lost: a refused Request changes keeps its notes and offers Try
// again, a plan passed or answered elsewhere hands its notes to the message's
// ordinary comments (an open note editor keeps its words), and a relaunch reads
// "answered" from the saved queue.
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('@/components/KeyboardAvoidingView', () => ({ KeyboardAvoidingView: host('KeyboardAvoidingView') }));
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'), Modal: host('Modal'), ScrollView: host('ScrollView'),
  KeyboardAvoidingView: host('KeyboardAvoidingView'), Platform: { OS: 'ios' },
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1, absoluteFill: {} },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Icon') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette }));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: { Light: 'l', Medium: 'm' } }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('Icon') }));
const { planAnswerPayload } = await import('@codecast/web/lib/planReview');
const { peekReviewBatch } = await import('@codecast/web/lib/reviewActions');
const { noteCallRefused, resetLateRefusalsForTest } = await import('@codecast/web/lib/lateRefusals');
const { LiveTailContext } = await import('@codecast/web/lib/conversationBlockContexts');
const { reconcileStorePendingCoverage } = await import('@codecast/web/hooks/usePendingMessageCoverage');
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
// A convex-shaped id, so a retry takes the store's server path (its `retryPendingMessage`, stubbed per test).
const SERVER_CONV = 'k'.padEnd(32, '7');

const PLAN = '## Retry webhooks\n\n1. Queue\n2. Worker';
const CONV = 'k57conversation';
const callOf = (id: string, plan = PLAN) => ({ id, name: 'ExitPlanMode', input: JSON.stringify({ plan }) });

let TestRenderer: typeof import('react-test-renderer');
let PlanModeCard: typeof import('./PlanModeCard').PlanModeCard;
let CommentEditorPanel: typeof import('@/components/comments/CommentEditor').CommentEditorPanel;
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;
const sends: string[] = [];

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
  ({ PlanModeCard } = await import('./PlanModeCard'));
  ({ CommentEditorPanel } = await import('@/components/comments/CommentEditor'));
});

let n = 0;
beforeEach(() => {
  sends.length = 0;
  sheets.length = 0;
  blockPress = null;
  resetLateRefusalsForTest();
  // The real store keeps the queue (pendingMessages), as the app does: only the network is stubbed.
  useInboxStore.setState({
    messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [callOf('call-new')] }] },
    sessions: { [CONV]: { _id: CONV, message_count: 3 }, [SERVER_CONV]: { _id: SERVER_CONV, message_count: 3 } },
    reviewComments: {},
    pendingMessages: {},
    sendMessageWhenReady: (_c: string, content: string) => { sends.push(content); n++; },
  } as never);
});
// A card left mounted keeps reacting to the store (a passed plan clears its notes).
const mounted: import('react-test-renderer').ReactTestRenderer[] = [];
afterEach(() => { mounted.splice(0).forEach((r) => TestRenderer.act(() => r.unmount())); useInboxStore.setState({ reviewComments: {}, pendingMessages: {} } as never); });

type Props = Partial<React.ComponentProps<typeof import('./PlanModeCard').PlanModeCard>>;
let id = 0;
function render(props: Props = {}, Card: typeof PlanModeCard = PlanModeCard, liveTail = true) {
  const tool = props.tool ?? callOf('call-new');
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => {
    r = TestRenderer.create(<LiveTailContext.Provider value={liveTail}><Card tool={tool} conversationId={CONV} messageId="m1" noteBatchId={CONV} canAnswer {...props} /></LiveTailContext.Provider>);
  });
  mounted.push(r);
  return r;
}
// What a relaunch leaves: the same saved store, and a card with no memory of its own.
let launches = 0;
const relaunched = async () => (await import(`./PlanModeCard?relaunch=${++launches}`)).PlanModeCard as typeof PlanModeCard;
const queue = (conv = CONV) => useInboxStore.getState().pendingMessages[conv] ?? [];
const batch = (conv = CONV) => (useInboxStore.getState().reviewComments[conv] ?? []).map((c) => `${c.id}@${c.messageId}`);
const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const buttons = (r: import('react-test-renderer').ReactTestRenderer) => r.root.findAll((n) => n.type === 'Pressable');
const press = (b: import('react-test-renderer').ReactTestInstance) => TestRenderer.act(() => { b.props.onPress(); });
const labels = (r: import('react-test-renderer').ReactTestRenderer) => buttons(r).map((b) => textOf(b));
// Request changes is dimmed while there is no note to send.
const dim = (r: import('react-test-renderer').ReactTestRenderer) => [buttons(r)[2].props.style].flat(3).some((x) => x?.opacity === 0.4);
const note = (idn: string, body: string, messageId = 'm1#plan') => ({ id: idn, messageId, blockIndex: 0, quote: `quote ${idn}`, body, createdAt: 1 });
// A distinct tool-call id per test: the sent memory is per call, as it is per card on screen.
const fresh = () => ({ ...callOf(`call-${++id}`) });
const setStore = (patch: unknown) => TestRenderer.act(() => { useInboxStore.setState(patch as never); });
const withNewest = (tool: { id: string }) => setStore({ messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }] } } as never);

describe('PlanModeCard', () => {
  test('in a window around a jump a plan the store still ends on offers no answers, and its notes stay', () => {
    const tool = fresh();
    withNewest(tool);
    setStore({ reviewComments: { [CONV]: [note('a', 'one')] } });
    expect(labels(render({ tool }, PlanModeCard, false)).filter((l) => /Start|Request changes/.test(l))).toEqual([]);
    expect(batch()).toEqual(['a@m1#plan']);
    expect(labels(render({ tool })).filter((l) => /Start|Request changes/.test(l))).toHaveLength(3);
  });

  test('a waiting plan shows its text, with its title said once, and three answers; Request changes starts dim', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    expect(textOf(r.root.findAll((x) => x.props.accessibilityRole === 'header')[0])).toBe('Plan');
    expect(textOf(r.root.findByProps({ testID: 'plan-text' }))).toBe(PLAN);
    expect(labels(r)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes']);
    expect(dim(r)).toBe(true);
  });

  test('Request changes pressed with no note sends nothing and says how to add one, until there is one', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    expect(textOf(r.root)).not.toContain('Hold a line to comment');
    press(buttons(r)[2]);
    expect(sends).toEqual([]);
    expect(queue()).toEqual([]);
    expect(textOf(r.root)).toContain('Hold a line to comment');
    expect(labels(r)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes']);
    setStore({ reviewComments: { [CONV]: [note('p1', 'too vague')] } });
    expect(textOf(r.root)).not.toContain('Hold a line to comment');
    press(buttons(r)[2]);
    expect(sends).toHaveLength(1);
  });

  test('one tap on Start sends the web\'s payload, naming the plan\'s call, once, and the card folds', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    press(buttons(r)[0]);
    expect(sends).toEqual([`{"__cc_poll":true,"keys":["1"],"display":"Start (clear context)","tool_use_id":"${tool.id}"}`]);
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
    expect(dim(r)).toBe(false);
    press(buttons(r)[2]);
    const sent = JSON.parse(sends[0]);
    expect(sent.keys).toEqual(['4']);
    expect(sent.text).toContain('The plan was NOT approved');
    expect(sent.text).toContain('too vague');
    expect(sent.text).toContain('add tests');
    expect(sent.text).not.toContain('about the prose');
    expect(sent.text).not.toContain('another plan');
    // The notes stay in the batch while the answer is on its way, and go once the server holds it.
    expect(batch()).toEqual(['p1@m1#plan', 'p2@m1#plan', 'b1@m1', 'q1@m9#plan']);
    TestRenderer.act(() => useInboxStore.getState().settleOptimisticMessage(CONV, queue()[0]._clientId!));
    expect(batch()).toEqual(['b1@m1', 'q1@m9#plan']);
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

  test('a plan the session moved past hands its notes to the message\'s ordinary comments', () => {
    const tool = fresh();
    useInboxStore.setState({
      messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }, { _id: 'm2', role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'later', name: 'ExitPlanMode', input: '{}' }] }] },
      reviewComments: { [CONV]: [note('p1', 'late'), note('b1', 'keep me', 'm1')] },
    } as never);
    render({ tool });
    expect(batch()).toEqual(['p1@m1', 'b1@m1']);
    expect(useInboxStore.getState().reviewComments[CONV]?.[0].body).toBe('late');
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
    setStore({ messages: { fork: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }] } } as never);
    expect(labels(render({ tool, conversationId: 'fork', noteBatchId: 'fork' }))[0]).toBe('Start, clear context');
  });

  test('a plan with no text to read says so and offers only Request changes', () => {
    for (const input of ['{', JSON.stringify({ plan: '  ' }), '{}']) {
      const tool = { ...fresh(), input }; withNewest(tool);
      setStore({ pendingMessages: {} });
      const r = render({ tool });
      expect(textOf(r.root)).toContain('No plan text');
      expect(labels(r)).toEqual(['Request changes']);
      press(buttons(r)[0]);
      expect(JSON.parse(sends.at(-1)!).keys).toEqual(['4']);
    }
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

  test('a plan answered elsewhere hands its notes to the message\'s ordinary comments', () => {
    const tool = fresh(); withNewest(tool);
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'late'), note('b1', 'keep me', 'm1')] } } as never);
    render({ tool, result: { content: 'ok' } });
    expect(batch()).toEqual(['p1@m1', 'b1@m1']);
  });

  test('a plan with a question waiting in its own message offers no answers', () => {
    const tool = fresh();
    useInboxStore.setState({ messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: 'ask', name: 'AskUserQuestion', input: '{}' }, { id: tool.id, name: 'ExitPlanMode', input: '{}' }] }] } } as never);
    expect(labels(render({ tool })).some((l) => l.startsWith('Start'))).toBe(false);
  });

  test('entering plan mode is a quiet row with no buttons', () => {
    const r = render({ tool: { id: 'enter-1', name: 'EnterPlanMode', input: '{}' } });
    expect(textOf(r.root)).toBe('Entered plan mode');
    expect(buttons(r)).toHaveLength(0);
  });
});

// A note is the person's words and is never lost.
describe('a plan\'s notes', () => {
  const onServer = (tool: ReturnType<typeof fresh>, retry: () => Promise<string | undefined>) => {
    useInboxStore.setState({
      messages: { [SERVER_CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: tool.input }] }] },
      reviewComments: { [SERVER_CONV]: [note('p1', 'too vague'), note('p2', 'add tests')] },
      retryPendingMessage: retry,
    } as never);
    return { tool, props: { tool, conversationId: SERVER_CONV, noteBatchId: SERVER_CONV } };
  };
  const failed = (conv: string) => TestRenderer.act(() => useInboxStore.getState().markOptimisticAsFailed(conv, queue(conv)[0]._clientId!));

  test('a refused Request changes keeps its notes and offers Try again, which sends the same bytes again', async () => {
    const retried: Array<{ conv: string; clientId?: string }> = [];
    const { tool, props } = onServer(fresh(), async () => 'pending');
    useInboxStore.setState({ retryPendingMessage: async (conv: string, ref: { clientId?: string }) => { retried.push({ conv, clientId: ref.clientId }); return 'pending'; } } as never);
    const r = render(props);
    press(buttons(r)[2]);
    const sentBytes = queue(SERVER_CONV)[0].content;
    failed(SERVER_CONV);
    // Not folded away with the notes gone: the answer shows as not sent, the notes are still in the batch, and the way to send again is on the card.
    expect(textOf(r.root)).toContain('Not sent · Requested changes');
    expect(batch(SERVER_CONV)).toEqual(['p1@m1#plan', 'p2@m1#plan']);
    expect(labels(r)).toContain('Try again');
    await TestRenderer.act(async () => { press(buttons(r).find((b) => textOf(b) === 'Try again')!); });
    expect(retried).toEqual([{ conv: SERVER_CONV, clientId: queue(SERVER_CONV)[0]._clientId }]);
    expect(queue(SERVER_CONV)[0].content).toBe(sentBytes);
    expect(queue(SERVER_CONV)[0]._isFailed).toBeUndefined();
    expect(labels(r)).not.toContain('Try again');
    expect(textOf(r.root)).not.toContain('Not sent');
    expect(sends).toHaveLength(1);
  });

  test('a retry that cannot be made leaves the answer refused and the button there', async () => {
    const { props } = onServer(fresh(), async () => undefined);
    const r = render(props);
    press(buttons(r)[2]);
    failed(SERVER_CONV);
    await TestRenderer.act(async () => { press(buttons(r).find((b) => textOf(b) === 'Try again')!); });
    expect(queue(SERVER_CONV)[0]._isFailed).toBe(true);
    expect(labels(r)).toContain('Try again');
    expect(batch(SERVER_CONV)).toEqual(['p1@m1#plan', 'p2@m1#plan']);
  });

  test('a refused answer to a plan answered elsewhere is dropped, and its notes join the ordinary comments', () => {
    const { tool, props } = onServer(fresh(), async () => 'pending');
    const r = render(props);
    press(buttons(r)[2]);
    failed(SERVER_CONV);
    TestRenderer.act(() => r.update(<PlanModeCard {...props} messageId="m1" canAnswer result={{ content: 'User rejected' }} />));
    expect(queue(SERVER_CONV)).toEqual([]);
    expect(batch(SERVER_CONV)).toEqual(['p1@m1', 'p2@m1']);
    expect(labels(r)).not.toContain('Try again');
  });

  test('a plan the agent passed while the answer was refused does the same', () => {
    const { tool, props } = onServer(fresh(), async () => 'pending');
    const r = render(props);
    press(buttons(r)[2]);
    failed(SERVER_CONV);
    TestRenderer.act(() => useInboxStore.setState({ messages: { [SERVER_CONV]: [
      { _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: tool.input }] },
      { _id: 'm2', role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'later', name: 'Bash', input: '{}' }] },
    ] } } as never));
    expect(queue(SERVER_CONV)).toEqual([]);
    expect(batch(SERVER_CONV)).toEqual(['p1@m1', 'p2@m1']);
  });

  test('an old window that no longer holds the plan never counts a refused answer as delivered', () => {
    const { props } = onServer(fresh(), async () => 'pending');
    const r = render(props);
    press(buttons(r)[2]);
    failed(SERVER_CONV);
    setStore({ messages: { [SERVER_CONV]: [{ _id: 'm0', role: 'user', content: 'older', timestamp: 0 }] } });
    expect(batch(SERVER_CONV)).toEqual(['p1@m1#plan', 'p2@m1#plan']);
    expect(queue(SERVER_CONV)[0]._isFailed).toBe(true);
  });

  test('unsent notes of a plan passed by, or answered elsewhere, move to the message\'s key with their words', () => {
    for (const how of ['passed', 'answered'] as const) {
      const tool = fresh(); withNewest(tool);
      useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'too vague'), note('p2', 'add tests')] } } as never);
      const r = render({ tool });
      expect(batch()).toEqual(['p1@m1#plan', 'p2@m1#plan']);
      if (how === 'passed') {
        TestRenderer.act(() => useInboxStore.setState({ messages: { [CONV]: [
          { _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] },
          { _id: 'm2', role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'later', name: 'Bash', input: '{}' }] },
        ] } } as never));
      } else {
        TestRenderer.act(() => r.update(<PlanModeCard tool={tool} conversationId={CONV} messageId="m1" noteBatchId={CONV} canAnswer result={{ content: 'ok' }} />));
      }
      expect(useInboxStore.getState().reviewComments[CONV]?.map((c) => [c.id, c.messageId, c.body])).toEqual([['p1', 'm1', 'too vague'], ['p2', 'm1', 'add tests']]);
    }
  });

  test('a note editor open when the plan is passed keeps the words typed in it', () => {
    const tool = fresh(); withNewest(tool);
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'too vague')] } } as never);
    const r = render({ tool });
    let editor!: import('react-test-renderer').ReactTestRenderer;
    TestRenderer.act(() => { editor = TestRenderer.create(<CommentEditorPanel target={{ conversationId: CONV, id: 'p1', isNew: false }} />); });
    mounted.push(editor);
    const input = () => editor.root.findByProps({ accessibilityLabel: 'Your comment' });
    TestRenderer.act(() => { input().props.onChangeText('too vague, and it skips the rollback'); });
    TestRenderer.act(() => r.update(<PlanModeCard tool={tool} conversationId={CONV} messageId="m1" noteBatchId={CONV} canAnswer result={{ content: 'ok' }} />));
    // The note moved under the editor, which still holds it and its words.
    expect(batch()).toEqual(['p1@m1']);
    expect(input().props.value).toBe('too vague, and it skips the rollback');
    const save = editor.root.findAll((n) => n.type === 'Pressable').find((b) => textOf(b) === 'Save')!;
    TestRenderer.act(() => { save.props.onPress(); });
    expect(useInboxStore.getState().reviewComments[CONV]?.map((c) => [c.id, c.messageId, c.body])).toEqual([['p1', 'm1', 'too vague, and it skips the rollback']]);
  });

  test('after a relaunch an answered plan offers no buttons, from the queue and not from memory', async () => {
    const tool = fresh(); withNewest(tool);
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'too vague')] } } as never);
    const first = render({ tool });
    press(buttons(first)[2]);
    mounted.splice(0).forEach((x) => TestRenderer.act(() => x.unmount()));
    const Fresh = await relaunched();
    const again = render({ tool }, Fresh);
    expect(labels(again).some((l) => l.startsWith('Start') || l === 'Request changes')).toBe(false);
    expect(textOf(again.root)).toContain('Requested changes');
    expect(sends).toHaveLength(1);
    expect(queue()).toHaveLength(1);
    // Its notes wait for the answer to be known delivered.
    expect(batch()).toEqual(['p1@m1#plan']);
  });

  test('after a relaunch a refused answer still offers Try again', async () => {
    const { tool, props } = onServer(fresh(), async () => 'pending');
    press(buttons(render(props))[2]);
    failed(SERVER_CONV);
    mounted.splice(0).forEach((x) => TestRenderer.act(() => x.unmount()));
    const Fresh = await relaunched();
    const again = render(props, Fresh);
    expect(labels(again)).toContain('Try again');
    expect(labels(again).some((l) => l.startsWith('Start'))).toBe(false);
    expect(batch(SERVER_CONV)).toEqual(['p1@m1#plan', 'p2@m1#plan']);
  });

  test('a queued answer of an earlier plan does not close the next plan', () => {
    const tool = fresh();
    useInboxStore.setState({
      messages: { [CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: Date.now() + 60_000, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: '{}' }] }] },
      pendingMessages: { [CONV]: [{ _id: 'old', _clientId: 'old', role: 'user', content: '{"__cc_poll":true,"keys":["4"],"text":"x","display":"Requested changes"}', timestamp: Date.now(), _isSettled: true }] },
    } as never);
    expect(labels(render({ tool })).slice(0, 2)).toEqual(['Start, clear context', 'Start, keep context']);
  });

  test('sent back with its notes before the app was closed, the plan drops them instead of handing them on', () => {
    const tool = fresh(); withNewest(tool);
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'too vague'), note('b1', 'keep me', 'm1')] } } as never);
    const said = `The user rejected the plan. The user said:\n${JSON.parse(planAnswerPayload('changes', peekReviewBatch(CONV, 'm1#plan'))).text}`;
    render({ tool, result: { content: said, is_error: true } });
    expect(batch()).toEqual(['b1@m1']);
  });

  test('delivered counts only while the plan is in these rows: an old window keeps the notes of an answer the queue let go of', () => {
    const tool = fresh(); withNewest(tool);
    useInboxStore.setState({ reviewComments: { [CONV]: [note('p1', 'too vague')] } } as never);
    press(buttons(render({ tool }))[2]);
    // One write, as opening an old window is: the rows change and the queue of the live tail is not there.
    setStore({ messages: { [CONV]: [{ _id: 'm0', role: 'user', content: 'older', timestamp: 0 }] }, pendingMessages: {} });
    expect(batch()).toEqual(['p1@m1#plan']);
  });
});

// The server's word on a send, through the pass the app runs each minute. A cancelled one never went: the daemon found it
// undeliverable, or someone took it out of the queue. It leaves the queue as a delivered one does.
describe('an answer that left the queue', () => {
  const onServer = (tool: ReturnType<typeof fresh>) => {
    useInboxStore.setState({
      messages: { [SERVER_CONV]: [{ _id: 'm1', role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: tool.id, name: 'ExitPlanMode', input: tool.input }] }] },
      reviewComments: { [SERVER_CONV]: [note('p1', 'too vague')] },
    } as never);
    return { tool, conversationId: SERVER_CONV, noteBatchId: SERVER_CONV };
  };
  const pass = (delivery: { settled: string[]; cancelled: string[] }) => TestRenderer.act(async () => {
    await reconcileStorePendingCoverage((async () => ({ access: 'granted', coverage: { kind: 'command-ids', commandIds: [] }, delivery: { failed: [], unknown: [], ...delivery } })) as never, () => true);
  });
  // The server lists a cancelled send as settled too.
  const cancel = () => { const id = queue(SERVER_CONV)[0]._clientId!; return pass({ settled: [id], cancelled: [id] }); };
  const deliver = () => pass({ settled: [queue(SERVER_CONV)[0]._clientId!], cancelled: [] });
  const addRows = (...rows: unknown[]) => setStore({ messages: { [SERVER_CONV]: [...useInboxStore.getState().messages[SERVER_CONV], ...rows] } });
  const OPEN = ['Start, clear context', 'Start, keep context', 'Request changes · 1'];

  test('cancelled, it opens the plan again with the notes, and the next answer carries them', async () => {
    const r = render(onServer(fresh()));
    press(buttons(r)[2]);
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
    await cancel();
    expect(queue(SERVER_CONV)).toEqual([]);
    expect(batch(SERVER_CONV)).toEqual(['p1@m1#plan']);
    expect(labels(r)).toEqual(OPEN);
    press(buttons(r)[2]);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toContain('too vague');
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
  });

  test('a cancelled Start opens the plan again too, and its notes stay', async () => {
    const r = render(onServer(fresh()));
    press(buttons(r)[0]);
    await cancel();
    expect(labels(r)).toEqual(OPEN);
    expect(batch(SERVER_CONV)).toEqual(['p1@m1#plan']);
  });

  test('cancelled while the card was off screen, it is open when drawn again', async () => {
    const props = onServer(fresh());
    press(buttons(render(props))[2]);
    mounted.splice(0).forEach((x) => TestRenderer.act(() => x.unmount()));
    await cancel();
    expect(labels(render(props))).toEqual(OPEN);
    expect(batch(SERVER_CONV)).toEqual(['p1@m1#plan']);
  });

  test('cancelled after the agent moved on, it hands the notes to the message\'s ordinary comments', async () => {
    const r = render(onServer(fresh()));
    press(buttons(r)[2]);
    addRows({ _id: 'm2', role: 'assistant', content: 'On to the next thing.', timestamp: 2 });
    await cancel();
    expect(batch(SERVER_CONV)).toEqual(['p1@m1']);
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
  });

  test('settled by the server, it went: the notes go, and the card stays answered once the queue lets go of it', async () => {
    const r = render(onServer(fresh()));
    press(buttons(r)[2]);
    await deliver();
    expect(batch(SERVER_CONV)).toEqual([]);
    setStore({ pendingMessages: {} });
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
    expect(textOf(r.root)).toContain('Requested changes');
  });

  test('echoed by the transcript before any settle, it went as well', () => {
    const r = render(onServer(fresh()));
    press(buttons(r)[2]);
    const { _clientId, content } = queue(SERVER_CONV)[0];
    setStore({ pendingMessages: {}, messages: { [SERVER_CONV]: [...useInboxStore.getState().messages[SERVER_CONV], { _id: 'u1', role: 'user', content, client_id: _clientId, timestamp: Date.now() }] } });
    expect(batch(SERVER_CONV)).toEqual([]);
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
  });
});

// The daemon presses a plan's key only when it can, and says so in a row that names the call (LateAnswerRail).
describe('an answer the daemon refused', () => {
  const settle = (answer = queue().at(-1)!._clientId!) => TestRenderer.act(() => useInboxStore.getState().settleOptimisticMessage(CONV, answer));
  const refuse = (call: string, at = Date.now()) => TestRenderer.act(() => noteCallRefused(call, at));

  test('opens the plan again with its three answers, and the next one is sent', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    press(buttons(r)[0]);
    settle();
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
    refuse(tool.id, Date.now() + 5);
    expect(labels(r)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes']);
    press(buttons(r)[1]);
    expect(sends.map((s) => JSON.parse(s).keys)).toEqual([['1'], ['3']]);
    // The new answer closes the card again: the refusal was of the first one.
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
  });

  test('refused while its answer is still on its way, then settled, it opens with answers that send', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    press(buttons(r)[0]);
    const answer = queue()[0]._clientId!;
    refuse(tool.id, Date.now() + 5);
    // The refusal has taken it out of the queue by then, so the word that it settled finds nothing.
    settle(answer);
    expect(labels(r)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes']);
    press(buttons(r)[1]);
    expect(sends.map((s) => JSON.parse(s).keys)).toEqual([['1'], ['3']]);
  });

  test('opens the plan while the queue still holds that answer, keeps its notes, and forgets it', () => {
    const tool = fresh(); withNewest(tool);
    setStore({ reviewComments: { [CONV]: [note('p1', 'too vague')] } });
    const r = render({ tool });
    press(buttons(r)[2]);
    // Not settled: the store hears that from a check that runs once a minute.
    expect(queue()).toHaveLength(1);
    refuse(tool.id, Date.now() + 5);
    expect(labels(r)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes · 1']);
    expect(batch()).toEqual(['p1@m1#plan']);
    expect(queue()).toEqual([]);
  });

  test('the queue\'s late word on the refused answer does not speak for the next one', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    press(buttons(r)[0]);
    const first = queue()[0]._clientId!;
    refuse(tool.id, Date.now() + 5);
    press(buttons(r)[1]);
    TestRenderer.act(() => useInboxStore.getState().markOptimisticAsFailed(CONV, first));
    // The next answer is on its way, and the card says so.
    expect(queue()).toHaveLength(1);
    expect(textOf(r.root)).toContain('Start, keep context');
    expect(labels(r).some((l) => /^Start|^Request/.test(l))).toBe(false);
    expect(textOf(r.root)).not.toContain('Not sent');
    // Cancelled, it leaves the card open, and the refused one is not there to be read in its place.
    TestRenderer.act(() => useInboxStore.getState().removeOptimisticMessage(CONV, queue()[0]._clientId!));
    expect(labels(r)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes']);
    expect(textOf(r.root)).not.toContain('Not sent');
  });

  test('on a phone whose clock runs behind, the next answer stays sent, also after a relaunch, until it is refused itself', async () => {
    const tool = fresh(); withNewest(tool);
    const answers = (of: TestRenderer.ReactTestRenderer) => labels(of).some((l) => l.startsWith('Start'));
    const r = render({ tool });
    press(buttons(r)[0]);
    const refusal = Date.now() + 5000;
    refuse(tool.id, refusal);
    press(buttons(r)[1]);
    expect(answers(r)).toBe(false);
    expect(queue().map((m) => JSON.parse(m.content!).keys)).toEqual([['3']]);
    mounted.splice(0).forEach((x) => TestRenderer.act(() => x.unmount()));
    // Only the queue is left to say when the answer was made, and the refusal's row is drawn again.
    resetLateRefusalsForTest();
    refuse(tool.id, refusal);
    const again = render({ tool }, await relaunched());
    expect(answers(again)).toBe(false);
    expect(queue()).toHaveLength(1);
    refuse(tool.id, refusal + 1000);
    expect(answers(again)).toBe(true);
    expect(queue()).toEqual([]);
  });

  test('after a relaunch the refusal opens a card whose refused answer the queue still holds', async () => {
    const tool = fresh(); withNewest(tool);
    press(buttons(render({ tool }))[0]);
    mounted.splice(0).forEach((x) => TestRenderer.act(() => x.unmount()));
    resetLateRefusalsForTest();
    refuse(tool.id, Date.now() + 5);
    const again = render({ tool }, await relaunched());
    expect(labels(again)).toEqual(['Start, clear context', 'Start, keep context', 'Request changes']);
  });

  test('a refusal of another call, or one from before this answer, leaves the card answered', () => {
    const tool = fresh(); withNewest(tool);
    const r = render({ tool });
    press(buttons(r)[0]);
    settle();
    refuse('toolu_other');
    refuse(tool.id, Date.now() - 60_000);
    expect(labels(r).some((l) => l.startsWith('Start'))).toBe(false);
  });

  test('after a relaunch the refusal does not open a card whose newer answer is still on its way', async () => {
    const tool = fresh(); withNewest(tool);
    press(buttons(render({ tool }))[0]);
    mounted.splice(0).forEach((x) => TestRenderer.act(() => x.unmount()));
    // The card's memory of the send is gone; the row of the earlier refusal is drawn again.
    resetLateRefusalsForTest();
    refuse(tool.id, Date.now() - 60_000);
    const again = render({ tool }, await relaunched());
    expect(labels(again).some((l) => l.startsWith('Start'))).toBe(false);
  });
});
