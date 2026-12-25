// The phone's "Since you looked" tile (RecapTile), drawn over host stand-ins for
// React Native with the web's hooks replaced by what they would hand it. The rule
// for what is drawn is the web's own (recapDue, recapTileView), so these prove the
// phone draws it: the groups and their chips, the skeleton against old bullets,
// nothing at all for a failed note, folded by the stored setting, a decision
// answered by its own card, a prompt opened where it sits, and that a folded tile
// asks the model for nothing. Run: bun test --isolate components/session/RecapTile.test.tsx
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
mock.module('react-native', () => ({ StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 }, View: host('View'), Pressable: host('Pressable') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('expo-haptics', () => ({ selectionAsync: () => Promise.resolve() }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = { text: '#000', textMuted: '#666', borderLight: '#ccc', card: '#fff', orange: '#cb4b16', cyan: '#2aa198' };
mock.module('@/constants/Theme', () => ({ useTheme: () => THEME, themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME) }));
mock.module('@/components/decisions/DecisionCard', () => ({ DecisionCard: host('DecisionCard') }));

// What the web hooks hand the tile, set per test.
type World = {
  prefs: { mode: 'always' | 'min' | 'off'; min: number; session: 'default' | 'always' | 'off' };
  open: boolean;
  recap: unknown;
  waiting: unknown[];
  asked?: string;
  featureEnabled?: boolean;
};
let world: World;
let recapCalls: Array<{ id: string; point: number; enabled: boolean }> = [];
let opened: boolean[] = [];
mock.module('@codecast/web/hooks/useRecapSettings', () => ({
  useSessionRecapEnabled: () => world.featureEnabled ?? true,
  useRecapSettings: () => ({ prefs: world.prefs, open: world.open, setOpen: (o: boolean) => opened.push(o) }),
}));
mock.module('@codecast/web/hooks/useRecap', () => ({ useRecap: (id: string, point: number, enabled: boolean) => { recapCalls.push({ id, point, enabled }); return world.recap; } }));
mock.module('@codecast/web/hooks/useSessionWaiting', () => ({ useSessionWaiting: () => world.waiting }));
mock.module('@codecast/web/hooks/useCoarseNow', () => ({ useCoarseNow: () => NOW }));
mock.module('@codecast/web/hooks/useDecisionQueue', () => ({ openQuestionFromMessages: () => (world.asked ? { question: { question: world.asked }, toolUseId: 't', createdAt: 0 } : null) }));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: (select: (s: unknown) => unknown) => select({ messages: {} }) }));

const NOW = new Date(2026, 11, 19, 12, 0).getTime();
const TODAY = new Date(2026, 11, 19, 9, 30).getTime();
const YESTERDAY = new Date(2026, 11, 18, 22, 15).getTime();
const visit = { until: 1000, surface: 'ios', new_count: 34, more: false };
const bullet = (group: 'did' | 'changed', text: string, id: string, at: number) => ({ group, text, message_id: id, at });

let TestRenderer: typeof import('react-test-renderer');
let RecapTile: typeof import('./RecapTile').RecapTile;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ RecapTile } = await import('./RecapTile'));
});
beforeEach(() => {
  world = { prefs: { mode: 'min', min: 10, session: 'default' }, open: true, recap: { status: 'ready', mode: 'messages', bullets: [], point: 1000 }, waiting: [] };
  recapCalls = [];
  opened = [];
});

const jumps: string[] = [];
let prompts = 0;
function render(v = visit) {
  jumps.length = 0;
  prompts = 0;
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<RecapTile conversationId="c1" visit={v} onJump={(id) => jumps.push(id)} onOpenPrompt={() => { prompts++; }} />); });
  return r.root;
}
const texts = (root: import('react-test-renderer').ReactTestInstance) => root.findAllByType('Text' as never).map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string').join(''));
const has = (root: import('react-test-renderer').ReactTestInstance, testID: string) => root.findAll((n) => n.props.testID === testID).length > 0;
const note = (status: 'pending' | 'ready' | 'failed', bullets: unknown[] = []) => ({ status, mode: 'messages', bullets, point: 1000 });

describe('when the tile is drawn', () => {
  test('when the session_recap feature is off, draws nothing and asks for nothing', () => {
    world.featureEnabled = false;
    world.prefs = { mode: 'always', min: 10, session: 'always' };
    expect(has(render(), 'recap-tile')).toBe(false);
    expect(recapCalls).toEqual([]);
  });

  test('a visit below the default count draws nothing, and asks for nothing', () => {
    const root = render({ ...visit, new_count: 3 });
    expect(has(root, 'recap-tile')).toBe(false);
    expect(recapCalls).toEqual([]);
  });

  test('the session\'s own choice wins, both ways', () => {
    world.prefs = { mode: 'always', min: 10, session: 'off' };
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    expect(has(render(), 'recap-tile')).toBe(false);
    world.prefs = { mode: 'off', min: 10, session: 'always' };
    expect(has(render({ ...visit, new_count: 1 }), 'recap-tile')).toBe(true);
  });
});

describe('the groups and their chips', () => {
  test('did and changed bullets, each with a chip that reads the message time and jumps to it', () => {
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY), bullet('changed', 'edited a.ts', 'm2', YESTERDAY)]);
    const root = render();
    const all = texts(root);
    expect(all).toContain('Since you looked');
    expect(all).toContain('34 new');
    expect(all).toContain('WHAT THE AGENT DID');
    expect(all).toContain('WHAT CHANGED');
    expect(all.some((t) => t.startsWith('ran the tests'))).toBe(true);
    const chips = root.findAll((n) => typeof n.type === 'string' && n.props.testID === 'msg-chip');
    expect(chips).toHaveLength(2);
    // Today reads the clock; before today, the date and the clock; `now` is the hook's.
    expect([chips[0].props.children].flat().join('')).toMatch(/9:30/);
    const earlier = [chips[1].props.children].flat().join('');
    expect(earlier).toMatch(/Dec/);
    expect(earlier).toMatch(/18/);
    TestRenderer.act(() => { chips[1].props.onPress(); });
    expect(jumps).toEqual(['m2']);
  });

  test('a group with no bullets is not drawn', () => {
    world.recap = note('ready', [bullet('changed', 'edited a.ts', 'm2', TODAY)]);
    const all = texts(render());
    expect(all).toContain('WHAT CHANGED');
    expect(all).not.toContain('WHAT THE AGENT DID');
  });
});

describe('the note\'s states', () => {
  test('a first note with no bullets is a skeleton', () => {
    world.recap = note('pending');
    expect(has(render(), 'recap-loading')).toBe(true);
    world.recap = undefined;
    expect(has(render(), 'recap-loading')).toBe(true);
  });

  test('old bullets stay while the note is written again, and after a rewrite failed: never a skeleton', () => {
    for (const status of ['pending', 'failed'] as const) {
      world.recap = note(status, [bullet('did', 'ran the tests', 'm1', TODAY)]);
      const root = render();
      expect(has(root, 'recap-loading')).toBe(false);
      expect(has(root, 'recap-bullet')).toBe(true);
    }
  });

  test('a failed note with nothing waiting draws nothing; with something waiting it keeps only that', () => {
    world.recap = note('failed');
    expect(has(render(), 'recap-tile')).toBe(false);
    world.waiting = [{ key: 'ask:c1', source: 'ask', conversationId: 'c1', question: 'Pick one', options: [], blocking: true, createdAt: 1 }];
    const root = render();
    expect(has(root, 'recap-tile')).toBe(true);
    expect(has(root, 'recap-loading')).toBe(false);
    expect(has(root, 'recap-bullet')).toBe(false);
  });

  test('an empty ready note goes away by itself, unless the header was pressed', () => {
    world.recap = note('ready');
    expect(has(render(), 'recap-tile')).toBe(false);
  });
});

describe('what is waiting on the person', () => {
  test('a decision is the phone\'s own decision card, and the count is in the header', () => {
    world.waiting = [{ key: 'decide:d1', source: 'decide', decisionId: 'd1', conversationId: 'c1', question: 'Ship it?', options: [], blocking: true, createdAt: 1 }];
    const root = render();
    expect(root.findByType('DecisionCard' as never).props.decisionRef).toBe('d1');
    expect(texts(root)).toContain('WAITING ON YOU');
    expect(texts(root)).toContain('1 waiting');
  });

  test('a prompt the session is parked on shows its question and an Open that takes the reader there', () => {
    world.waiting = [{ key: 'ask:c1', source: 'ask', conversationId: 'c1', question: 'Waiting on you', options: [], blocking: true, createdAt: 1 }];
    world.asked = 'Which database?';
    const root = render();
    expect(texts(root)).toContain('Which database?');
    const open = root.findByProps({ testID: 'recap-waiting-prompt' }).findByType('Pressable' as never);
    TestRenderer.act(() => { open.props.onPress(); });
    expect(prompts).toBe(1);
  });
});

describe('folded and open', () => {
  test('folded, only the header is drawn and the model is not asked', () => {
    world.open = false;
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    const root = render();
    expect(has(root, 'recap-tile')).toBe(true);
    expect(has(root, 'recap-bullet')).toBe(false);
    expect(recapCalls.every((c) => c.enabled === false)).toBe(true);
  });

  test('open, the note is asked for the visit\'s starting point', () => {
    render();
    expect(recapCalls[0]).toEqual({ id: 'c1', point: 1000, enabled: true });
  });

  test('pressing the header flips the stored state', () => {
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    const root = render();
    TestRenderer.act(() => { root.findByProps({ accessibilityLabel: 'Since you looked' }).props.onPress(); });
    expect(opened).toEqual([false]);
  });
});
