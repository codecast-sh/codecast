// The phone's flow surfaces in a workspace where one repository has its own `change` and another runs the stock Ship:
// a session's card draws the flow its own repository runs, an edit draws over the shipped flow, and a run's page links
// the flow that run ran. The store is real; the native parts are named hosts.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
const pushed: string[] = [];
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'), ScrollView: host('ScrollView'),
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('expo-router', () => ({ useRouter: () => ({ push: (r: string) => pushed.push(r) }) }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.3, useTheme: () => new Proxy({}, { get: () => '#000' }), themedStyles: (f: (t: unknown) => unknown) => f(new Proxy({}, { get: () => '#000' })) }));
mock.module('@/constants/fonts', () => ({ codeFont: {} }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@/components/marks', () => ({ EntityKindIcon: host('Kind') }));
mock.module('@/components/CodeRuns', () => ({ CodeRuns: host('CodeRuns') }));
mock.module('@/components/CastDiff', () => ({ CastDiff: host('CastDiff') }));
mock.module('@/components/decisions/DecisionCard', () => ({ DecisionCard: host('DecisionCard') }));
mock.module('@/lib/linkRoutes', () => ({ mobileRouteForUrl: (u: string) => (u.startsWith('/changes/') ? u.replace('/changes/', '/change/') : null) }));
mock.module('@/lib/links', () => ({ openAppRoute: (_r: unknown, to: string) => { pushed.push(to); } }));
mock.module('./ResumeAtAction', () => ({ ResumeAtAction: host('ResumeAtAction') }));
const sync = { ...(await import('@codecast/web/hooks/useSyncCollection')) };
mock.module('@codecast/web/hooks/useSyncCollection', () => ({ ...sync, useSyncCollection: () => ({ ready: true }) }));
mock.module('@codecast/web/hooks/useJourneyViewer', () => ({ useJourneyViewer: () => ({ id: 'u1', ask: null }) }));

const { useInboxStore } = await import('@codecast/web/store/inboxStore');
const { MessageIdentity } = await import('@codecast/web/lib/conversationBlockContexts');

let TestRenderer: typeof import('react-test-renderer');
let cards: typeof import('./FlowCard');
let RunFlowLink: typeof import('../flow/RunFlowLink').RunFlowLink;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  cards = await import('./FlowCard');
  ({ RunFlowLink } = await import('../flow/RunFlowLink'));
});

const UM = 'union-ai/union-mobile', SITE = 'union-ai/site';
const drive = {
  slug: 'change', name: 'change', kind: 'line', label: 'Drive', description: null, takes: ['branch'],
  nodes: [{ id: 'start', label: 'start', type: 'start' }, { id: 'drive', label: 'Drive the landing', type: 'agent' }, { id: 'done', label: 'Merged', type: 'exit' }],
  edges: [{ from: 'start', to: 'drive' }, { from: 'drive', to: 'done' }],
};
const main = (repository: string, flows: any[]) => ({ _id: `main:${repository}`, root: `main:${repository}`, repository, space: 'team:t1', flows, updated_at: 1 });
beforeEach(() => {
  pushed.length = 0;
  useInboxStore.setState({
    currentUser: { _id: 'u1' }, teams: [{ _id: 't1' }],
    repoFlows: Object.fromEntries([main(UM, [drive]), main(SITE, []), { _id: 'c1', root: '/work', repository: SITE, flows: [], updated_at: 9 }].map((r) => [r._id, r])),
    sessions: { s1: { _id: 's1', git_root: '/work', git_remote_url: `git@github.com:${SITE}.git`, team_id: 't1' } },
    clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: 't1' } },
  } as any);
});

async function mount(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(node); });
  return { root: r.root, words: JSON.stringify(r.toJSON()) };
}

test("a session's card draws the flow its own repository runs", async () => {
  const { words } = await mount(<cards.FlowCard slug="change" conversationId="s1" />);
  expect(words).toContain('Ship');
  expect(words).not.toContain('Drive');
});

test('a fence in a message reads the session it is in', async () => {
  const { words } = await mount(<MessageIdentity.Provider value={{ conversationId: 's1', messageId: 'm1' }}><cards.FlowCard slug="change" /></MessageIdentity.Provider>);
  expect(words).not.toContain('Drive');
});

test('an edit with no graph of its own draws over the shipped flow', async () => {
  const { words } = await mount(<cards.FlowEditCard edit={{ flow: 'change', base: 'change', file: 'x', graph_hash: 'h', changes: [], repository: UM } as any} />);
  expect(words).toContain('Verdicts');
  expect(words).not.toContain('Drive');
});

test("a run's page opens the flow that run ran, and no page for one the workspace does not list", async () => {
  const flow = (slug: string, repository?: string) => ({ ...drive, slug, repository, runs_as: 'change', where: repository ? 'repo' : 'shipped' }) as any;
  const link = async (repository: string, f: any) => {
    const { root } = await mount(<RunFlowLink run={{ _id: 'r', workflow_name: 'change', repository } as any} flow={f} label="Ship" />);
    const press = root.findByProps({ testID: 'run-flow' });
    if (!press.props.disabled) press.props.onPress();
    return press.props.disabled ? null : pushed.at(-1);
  };
  expect(await link(SITE, flow('change@codecast'))).toBe(`/flow/${encodeURIComponent('change@codecast')}`);
  expect(await link(UM, flow('change', UM))).toBe(`/flow/${encodeURIComponent(`change@${UM}`)}`);
  expect(await link('acme/none', flow('change'))).toBeNull();
});

test('the card of a run that ships a change names it and opens it, in place of its task', async () => {
  const run = { _id: 'r9', workflow_name: 'change', workflow_slug: 'change', repository: SITE, status: 'running', current_node_id: 'ci', node_statuses: [], created_at: 1, workspace: 'team:t1', task_short_id: 'ct-7' };
  const show = async (row: Record<string, unknown>) => { useInboxStore.setState({ workflowRuns: { r9: row } } as any); return mount(<cards.FlowRunCard runId="r9" />); };
  const { root, words } = await show({ ...run, change_short_id: 'chg-1', change_title: 'Say why it stopped' });
  expect(words).toContain('Say why it stopped');
  expect(words).not.toContain('ct-7');
  root.findByProps({ testID: 'flow-card-change' }).props.onPress();
  expect(pushed).toEqual(['/change/chg-1']);
  const before = await show(run);
  expect(before.words).toContain('ct-7');
  expect(before.root.findAllByProps({ testID: 'flow-card-change' })).toHaveLength(0);
});
