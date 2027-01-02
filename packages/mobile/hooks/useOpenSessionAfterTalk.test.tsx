// An answer in the person's own words brings the asking session on screen, once:
// never a second copy over the one they are in or came from. The real card and
// the real decision page answer over the real stack router (expo-router's own
// version of it), with React Native and the feeds replaced by stand-ins.
// Run: bun test --isolate hooks/useOpenSessionAfterTalk.test.tsx
import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { decisionPushAnswer } from '@codecast/shared/contracts/decisionPush';
import { holdPushPick } from '@/lib/pushPick';
import { noteSessionScreen } from '@/lib/sessionScreens';

const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
const nothing = () => null;
const theme = new Proxy({}, { get: () => '#000' });

const row = { _id: 'd1', short_id: 'sd-1', conversation_id: 'conv-x', question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }], kind: 'single', status: 'pending', blocking: true };
const item = { key: 'decide:d1', source: 'decide', decisionId: 'd1', conversationId: 'conv-x', question: row.question, options: row.options, blocking: true };
const answered: unknown[] = [];
const inInbox: string[] = [];
let gone = false;
const state = { sessionDecisions: { d1: row }, decisionDetails: {}, drafts: {}, sessions: {}, currentUser: { _id: 'me' }, answerDecision: (_id: string, input: unknown) => answered.push(input), snoozeDecision: nothing };
const useInboxStore = Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state });

// The root stack, driven by the router the app runs.
type Route = { key: string; name: string; params?: object };
type Action = { type: string; payload?: object };
let stack: { key: string; index: number; routes: Route[] };
let dispatch: (action: Action) => void;
const session = (href: string) => ({ name: 'session/[id]', params: { id: href.replace('/session/', '') } });
const router = {
  push: (href: string) => dispatch({ type: 'PUSH', payload: session(href) }),
  replace: (href: string) => dispatch({ type: 'REPLACE', payload: session(href) }),
  dismiss: (count: number) => dispatch({ type: 'POP', payload: { count } }),
  back: () => dispatch({ type: 'GO_BACK' }),
};

mock.module('expo-router', () => ({
  useRouter: () => router,
  useNavigation: () => ({ getState: () => stack }),
  useLocalSearchParams: () => ({ id: 'd1' }),
  Stack: { Screen: nothing },
}));
mock.module('@/components/KeyboardAvoidingView', () => ({ KeyboardAvoidingView: host('KeyboardAvoidingView') }));
mock.module('react-native', () => ({
  ActivityIndicator: host('ActivityIndicator'), View: host('View'), Pressable: host('Pressable'), ScrollView: host('ScrollView'), TouchableOpacity: host('TouchableOpacity'), KeyboardAvoidingView: host('KeyboardAvoidingView'),
  Platform: { OS: 'ios' }, StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('expo-haptics', () => ({ notificationAsync: async () => {}, NotificationFeedbackType: { Success: 's' } }));
mock.module('@expo/vector-icons/Feather', () => ({ default: nothing }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/constants/Theme', () => ({ useTheme: () => theme, themedStyles: () => ({}), Spacing: {}, BorderRadius: {} }));
mock.module('@/components/MarkdownRenderer', () => ({ MarkdownContent: nothing }));
mock.module('@/components/CollapsibleBody', () => ({ CollapsibleBody: nothing }));
mock.module('@/components/PageEmbed', () => ({ PageEmbed: nothing }));
mock.module('@/components/decisions/QueueMeta', () => ({ QueueChip: nothing, askingSessionLine: () => null }));
mock.module('@/components/decisions/AnswerControls', () => ({ AnswerControls: host('AnswerControls'), AnswerButton: nothing, appAnswerLook: () => ({}) }));
mock.module('@/components/decisions/DesignStage', () => ({ DesignStage: nothing, DesignHead: nothing, DesignStrip: nothing }));
mock.module('@/components/decisions/DecisionThread', () => ({ DecisionThread: nothing }));
mock.module('@/components/decisions/DecisionSource', () => ({ DecisionSource: nothing }));
mock.module('@/components/flow/FlowContext', () => ({ FlowContext: nothing }));
mock.module('@/lib/presence', () => ({ confirmPresence: async () => 'ok' }));
mock.module('@/lib/popups', () => ({ appAlert: nothing, appPickDate: nothing }));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore, rosterEscalationTargets: () => [] }));
mock.module('@codecast/web/store/orgSlice', () => ({ windowOrgTree: () => null }));
mock.module('@codecast/web/lib/activeTeam', () => ({ teamMembersOf: () => [] }));
mock.module('@codecast/web/lib/priorities', () => ({ wakesLabel: () => '' }));
const queue = { ...(await import('@codecast/web/lib/decisionQueue')) };
mock.module('@codecast/web/lib/decisionQueue', () => ({ ...queue, decisionQueueItems: () => [item] }));
mock.module('@codecast/web/lib/putSessionInInbox', () => ({ putSessionInInbox: (id: string) => inInbox.push(id) }));
mock.module('@codecast/web/hooks/useDecisionQueue', () => ({ useDecisionQueue: () => [item] }));
mock.module('@codecast/web/hooks/useParkCandidates', () => ({ parkedOnOf: nothing, useParkCandidates: () => [] }));
mock.module('@codecast/web/hooks/useDecisionDraft', () => ({ useDecisionDraft: () => [{ otherText: 'use the second one' }, nothing] }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));
mock.module('@codecast/web/hooks/useSyncDecisionDetail', () => ({ useSyncDecisionDetail: () => ({ ready: true, missing: gone, gone, decision: gone ? undefined : row }), useDecisionDetail: () => undefined }));
mock.module('@codecast/web/hooks/useDecisionSet', () => ({ useDecisionSet: () => new Map() }));
mock.module('@codecast/web/hooks/useCoarseNow', () => ({ useCoarseNow: () => 0 }));

let TestRenderer: typeof import('react-test-renderer');
let DecisionCard: typeof import('@/components/decisions/DecisionCard').DecisionCard;
let DecisionScreen: React.ComponentType;
let start: (routes: Route[]) => void;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ DecisionCard } = await import('@/components/decisions/DecisionCard'));
  DecisionScreen = (await import('@/app/decisions/[id]')).default;

  // The router package belongs to @react-navigation/native, so it resolves from there.
  const from = (name: string, dir: string) => Bun.resolveSync(name, require('path').dirname(dir));
  const core = from('@react-navigation/core', from('@react-navigation/native/package.json', import.meta.path));
  const { StackRouter } = await import(from('@react-navigation/routers', core));
  const engine = StackRouter({});
  const names = ['(tabs)', 'session/[id]', 'org/[id]/index', 'doc/[id]', 'decisions/index', 'decisions/[id]'];
  const options = { routeNames: names, routeParamList: {}, routeGetIdList: {} };
  start = (routes) => { stack = engine.getRehydratedState({ routes, index: routes.length - 1 }, options); };
  dispatch = (action) => {
    const next = engine.getStateForAction(stack, action, options);
    if (!next) throw new Error(`The stack did not handle ${action.type}`);
    stack = engine.getRehydratedState(next, options);
  };
});

let closeAll: Array<() => void> = [];
beforeEach(() => { gone = false; answered.length = 0; inInbox.length = 0; });
afterEach(() => { closeAll.forEach((close) => close()); closeAll = []; });

/** Open these screens, bottom first; one drawn by a session screen names its conversation. */
function open(...screens: Array<{ name: string; id?: string; shows?: string }>) {
  start(screens.map((s, i) => ({ key: `k${i}`, name: s.name, params: s.id ? { id: s.id } : undefined })));
  closeAll = screens.flatMap((s, i) => (s.shows ? [noteSessionScreen(`k${i}`, s.shows)] : []));
}
const tabs = { name: '(tabs)' };
const sessionX = { name: 'session/[id]', id: 'conv-x', shows: 'conv-x' };
const sessionY = { name: 'session/[id]', id: 'conv-y', shows: 'conv-y' };
const page = { name: 'decisions/[id]', id: 'd1' };
const screens = () => stack.routes.map((r) => [r.name, (r.params as { id?: string } | undefined)?.id].filter(Boolean).join(' '));
const X = 'session/[id] conv-x';

function answerIn(el: React.ReactElement, input: object = { text: 'use the second one' }) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(el); });
  const controls = r.root.findAll((n) => (n.type as unknown) === 'AnswerControls');
  TestRenderer.act(() => {
    if (controls.length) controls[0].props.onAnswer(input);
    // The docked card has its own box, whose Send appears once words are typed.
    else r.root.findAll((n) => (n.type as unknown) === 'Pressable' && n.findAll((c) => (c.type as unknown) === 'Text' && c.props.children === 'Send').length > 0)[0].props.onPress();
  });
  TestRenderer.act(() => r.unmount());
  expect(answered).toEqual([input]);
}

test('a card in the asking session\'s own screen puts it in the inbox and opens nothing', () => {
  open(tabs, sessionX);
  answerIn(<DecisionCard decisionRef="d1" />);
  expect(screens()).toEqual(['(tabs)', X]);
  expect(inInbox).toEqual(['conv-x']);
});

test('nor does the card docked over its composer', () => {
  open(tabs, sessionX);
  answerIn(<DecisionCard decisionRef="d1" docked />);
  expect(screens()).toEqual(['(tabs)', X]);
  expect(inInbox).toEqual(['conv-x']);
});

test('a role\'s page, or a link by short id, is that session\'s screen too', () => {
  for (const own of [{ name: 'org/[id]/index', id: 'role-1', shows: 'conv-x' }, { name: 'session/[id]', id: 'jx7abcd', shows: 'conv-x' }]) {
    closeAll.forEach((close) => close());
    answered.length = 0;
    open(tabs, own);
    answerIn(<DecisionCard decisionRef="d1" />);
    expect(screens()).toEqual(['(tabs)', `${own.name} ${own.id}`]);
  }
});

test('a card somewhere else opens the session over it', () => {
  open(tabs, sessionY);
  answerIn(<DecisionCard decisionRef="d1" />);
  expect(screens()).toEqual(['(tabs)', 'session/[id] conv-y', X]);
  expect(inInbox).toEqual(['conv-x']);
});

test('a card on a screen opened from the session goes back to it', () => {
  open(tabs, sessionX, { name: 'doc/[id]', id: 'doc1' });
  answerIn(<DecisionCard decisionRef="d1" />);
  expect(screens()).toEqual(['(tabs)', X]);
});

test('the decision page opened from the asking session goes back to it', () => {
  open(tabs, sessionX, page);
  answerIn(<DecisionScreen />);
  expect(screens()).toEqual(['(tabs)', X]);
  expect(stack.routes[1].key).toBe('k1');
  expect(inInbox).toEqual(['conv-x']);
});

test('the decision page over another session is replaced, and that session stays as it was', () => {
  open(tabs, sessionY, page);
  answerIn(<DecisionScreen />);
  expect(screens()).toEqual(['(tabs)', 'session/[id] conv-y', X]);
  expect(stack.routes[1].key).toBe('k1');
});

test('the decision page over the queue is replaced', () => {
  open(tabs, { name: 'decisions/index' }, page);
  answerIn(<DecisionScreen />);
  expect(screens()).toEqual(['(tabs)', 'decisions/index', X]);
});

test('picking an option is not talking: no session opens from a card', () => {
  open(tabs, sessionY);
  answerIn(<DecisionCard decisionRef="d1" />, { index: 1 });
  expect(screens()).toEqual(['(tabs)', 'session/[id] conv-y']);
  expect(inInbox).toEqual([]);
});

test('a decision the server says is gone shows none of the copy the phone holds', () => {
  open(tabs, page);
  gone = true;
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<DecisionScreen />); });
  const drawn = JSON.stringify(r.toJSON());
  expect(drawn).toContain('This decision is gone.');
  expect(drawn).not.toContain(row.question);
  expect(r.root.findAll((n) => (n.type as unknown) === 'AnswerControls')).toEqual([]);
  TestRenderer.act(() => r.unmount());
});

test('a number pressed on the push answers the page it opened, which stays to say what was answered', () => {
  open(tabs, page);
  holdPushPick({ ...decisionPushAnswer({ id: row.short_id, question: row.question, options: row.options }), index: 1 });
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<DecisionScreen />); });
  expect(answered).toEqual([{ index: 1 }]);
  expect(screens()).toEqual(['(tabs)', 'decisions/[id] d1']);
  TestRenderer.act(() => r.unmount());
});
