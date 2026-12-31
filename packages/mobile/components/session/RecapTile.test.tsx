// The phone's "Since you looked" tile (RecapTile), drawn over host stand-ins for
// React Native with the web's hooks replaced by what they would hand it. The rule
// for what is drawn is the web's own (recapDue, recapTileView), so these prove the
// phone draws it: the groups and their chips, one line while the note is written,
// a note that lands waiting for a press, nothing at all for a failed note that
// mounts with nothing waiting, folded by the stored setting, a decision answered
// by its own card, a prompt opened where it sits, and a header that is a button
// only when a press shows something. Run: bun test --isolate components/session/RecapTile.test.tsx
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
mock.module('./RecapPulse', () => ({ RecapPulse: () => React.createElement('View', { testID: 'recap-loading' }) }));

// What the web hooks hand the tile, set per test.
type World = {
  prefs: { mode: 'always' | 'min' | 'off'; min: number; session: 'default' | 'always' | 'off' };
  open: boolean;
  recap: unknown;
  waiting: unknown[];
  asked?: string;
  featureEnabled?: boolean;
  /** The server said the reader may not read the session. */
  lost?: boolean;
};
let world: World;
let recapCalls: Array<{ id: string; point: number }> = [];
let opened: boolean[] = [];
mock.module('@codecast/web/hooks/useRecapSettings', () => ({
  useSessionRecapEnabled: () => world.featureEnabled ?? true,
  useRecapSettings: () => ({ prefs: world.prefs, open: world.open, setOpen: (o: boolean) => opened.push(o) }),
}));
mock.module('@codecast/web/hooks/useRecap', () => ({ useRecap: (id: string, point: number) => { recapCalls.push({ id, point }); return world.recap; }, useRecapLost: () => world.lost ?? false }));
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
  const header = (root: import('react-test-renderer').ReactTestInstance) => root.findAll((n) => n.props.testID === 'recap-header' || String(n.props.accessibilityLabel ?? '').startsWith('Since you looked'));
  const buttons = (root: import('react-test-renderer').ReactTestInstance) => root.findAllByType('Pressable' as never);

  test('a first note being written is one line: the title, the pulse and no body, and the header is not a button', () => {
    for (const recap of [note('pending'), undefined]) {
      world.recap = recap;
      const root = render();
      expect(has(root, 'recap-tile')).toBe(true);
      expect(has(root, 'recap-loading')).toBe(true);
      expect(texts(root)).toContain('Writing');
      expect(buttons(root)).toHaveLength(0);
      expect(has(root, 'recap-bullet')).toBe(false);
      expect(root.findAllByType('Feather' as never)).toHaveLength(0);
    }
  });

  test('old bullets stay while the note is written again, and after a rewrite failed: never the pulse', () => {
    for (const status of ['pending', 'failed'] as const) {
      world.recap = note(status, [bullet('did', 'ran the tests', 'm1', TODAY)]);
      const root = render();
      expect(has(root, 'recap-loading')).toBe(false);
      expect(has(root, 'recap-bullet')).toBe(true);
    }
  });

  test('a failed or empty note mounts as nothing when nothing waits, and keeps only what waits when something does', () => {
    for (const recap of [note('failed'), note('ready')]) {
      world.recap = recap;
      world.waiting = [];
      expect(has(render(), 'recap-tile')).toBe(false);
      world.waiting = [{ key: 'ask:c1', source: 'ask', conversationId: 'c1', question: 'Pick one', options: [], blocking: true, createdAt: 1 }];
      const root = render();
      expect(has(root, 'recap-tile')).toBe(true);
      expect(has(root, 'recap-loading')).toBe(false);
      expect(has(root, 'recap-bullet')).toBe(false);
    }
  });

  test('a note that lands while the line is on the page opens nothing: the line says ready, a press opens it', () => {
    world.recap = undefined;
    let r!: import('react-test-renderer').ReactTestRenderer;
    TestRenderer.act(() => { r = TestRenderer.create(<RecapTile conversationId="c1" visit={visit} onJump={() => {}} onOpenPrompt={() => {}} />); });
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    TestRenderer.act(() => { r.update(<RecapTile conversationId="c1" visit={{ ...visit }} onJump={() => {}} onOpenPrompt={() => {}} />); });
    expect(texts(r.root)).toContain('Note ready');
    expect(has(r.root, 'recap-loading')).toBe(false);
    expect(has(r.root, 'recap-bullet')).toBe(false);
    const press = r.root.findByProps({ accessibilityRole: 'button', accessibilityLabel: 'Since you looked, 34 new, Note ready' });
    expect(press.props.accessibilityState).toEqual({ expanded: false });
    TestRenderer.act(() => { press.props.onPress(); });
    expect(has(r.root, 'recap-bullet')).toBe(true);
    // A held note is revealed by the press, not folded: the stored fold is not touched.
    expect(opened).toEqual([]);
  });

  test('a note that failed while the line is on the page leaves the line, with a quiet word and no button', () => {
    world.recap = undefined;
    let r!: import('react-test-renderer').ReactTestRenderer;
    TestRenderer.act(() => { r = TestRenderer.create(<RecapTile conversationId="c1" visit={visit} onJump={() => {}} onOpenPrompt={() => {}} />); });
    world.recap = note('failed');
    TestRenderer.act(() => { r.update(<RecapTile conversationId="c1" visit={{ ...visit }} onJump={() => {}} onOpenPrompt={() => {}} />); });
    expect(has(r.root, 'recap-tile')).toBe(true);
    expect(texts(r.root)).toContain('No note');
    expect(has(r.root, 'recap-loading')).toBe(false);
    expect(r.root.findAllByType('Pressable' as never)).toHaveLength(0);
    expect(header(r.root).length).toBeGreaterThan(0);
  });

  test('a note written again while an older one is drawn: the old bullets stay, the line says ready, a press shows the new one', () => {
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    let r!: import('react-test-renderer').ReactTestRenderer;
    const tile = () => <RecapTile conversationId="c1" visit={{ ...visit }} onJump={() => {}} onOpenPrompt={() => {}} />;
    TestRenderer.act(() => { r = TestRenderer.create(tile()); });
    world.recap = note('ready', [bullet('did', 'pushed the branch', 'm9', TODAY)]);
    TestRenderer.act(() => { r.update(tile()); });
    expect(texts(r.root).some((t) => t.startsWith('ran the tests'))).toBe(true);
    expect(texts(r.root).some((t) => t.startsWith('pushed the branch'))).toBe(false);
    expect(texts(r.root)).toContain('Note ready');
    TestRenderer.act(() => { r.root.findByType('Pressable' as never).props.onPress(); });
    expect(texts(r.root).some((t) => t.startsWith('pushed the branch'))).toBe(true);
    expect(texts(r.root).some((t) => t.startsWith('ran the tests'))).toBe(false);
    expect(opened).toEqual([]);
  });

  test('the first items that wait, arriving while the row is mounted, show as a count and open on a press', () => {
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    let r!: import('react-test-renderer').ReactTestRenderer;
    const tile = () => <RecapTile conversationId="c1" visit={{ ...visit }} onJump={() => {}} onOpenPrompt={() => {}} />;
    TestRenderer.act(() => { r = TestRenderer.create(tile()); });
    world.waiting = [{ key: 'decide:d1', source: 'decide', decisionId: 'd1', conversationId: 'c1', question: 'Ship it?', options: [], blocking: true, createdAt: 1 }];
    TestRenderer.act(() => { r.update(tile()); });
    expect(texts(r.root)).toContain('1 waiting');
    expect(r.root.findAllByType('DecisionCard' as never)).toHaveLength(0);
    TestRenderer.act(() => { r.root.findByType('Pressable' as never).props.onPress(); });
    expect(r.root.findAllByType('DecisionCard' as never)).toHaveLength(1);
  });

  test('a folded tile whose note was never asked has no pulse and no word, and its header unfolds it', () => {
    world.open = false;
    world.recap = undefined;
    const root = render();
    expect(has(root, 'recap-loading')).toBe(false);
    expect(texts(root)).not.toContain('Writing');
    const press = root.findByType('Pressable' as never);
    TestRenderer.act(() => { press.props.onPress(); });
    expect(opened).toEqual([true]);
  });

  test('the header button reads the whole line aloud: title, count, status and what waits', () => {
    world.recap = undefined;
    world.open = false;
    world.waiting = [{ key: 'ask:c1', source: 'ask', conversationId: 'c1', question: 'Pick one', options: [], blocking: true, createdAt: 1 }];
    expect(render().findByType('Pressable' as never).props.accessibilityLabel).toBe('Since you looked, 34 new, 1 waiting');
    world.open = true;
    expect(render().findAllByType('Pressable' as never)[0].props.accessibilityLabel).toBe('Since you looked, 34 new, Writing, 1 waiting');
  });

  test('at the largest text the status gives way first, then the count, what is left wraps, and the title, the pill and the chevron stay whole', () => {
    world.recap = undefined;
    world.waiting = [{ key: 'ask:c1', source: 'ask', conversationId: 'c1', question: 'Pick one', options: [], blocking: true, createdAt: 1 }];
    const root = render();
    const flat = (n: import('react-test-renderer').ReactTestInstance) => [n.props.style].flat(Infinity).filter(Boolean).reduce((a: Record<string, unknown>, b) => ({ ...a, ...(b as object) }), {});
    const shrink = (testID: string) => flat(root.findByProps({ testID }) as never).flexShrink as number;
    expect(shrink('recap-waiting-count')).toBe(0);
    const headerStyle = (root.findAllByType('Pressable' as never)[0].props.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }).flat(Infinity).filter(Boolean) as Array<Record<string, unknown>>;
    expect(headerStyle.some((x) => x.flexWrap === 'wrap')).toBe(true);
    expect(shrink('recap-status')).toBeGreaterThan(0);
    const textStyle = (label: string) => flat(root.findAllByType('Text' as never).find((t) => t.props.children === label)!).flexShrink as number;
    expect(textStyle('Since you looked')).toBe(0);
    expect(textStyle('34 new')).toBeGreaterThan(0);
    expect(shrink('recap-status')).toBeGreaterThan(textStyle('34 new'));
    for (const t of root.findAllByType('Text' as never).filter((x) => ['Since you looked', '34 new', 'Writing'].includes(String(x.props.children)))) expect(t.props.numberOfLines).toBe(1);
  });

  test('the pressed fill and the header follow the card\'s corners: round, and square only where the body joins', () => {
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    const open = render().findByType('Pressable' as never);
    const styleOf = (pressed: boolean) => (open.props.style as (s: { pressed: boolean }) => unknown[])({ pressed }).flat(Infinity).filter(Boolean) as Array<Record<string, unknown>>;
    expect(styleOf(false).some((x) => x.borderTopLeftRadius === 9 && x.borderTopRightRadius === 9)).toBe(true);
    expect(styleOf(true).some((x) => typeof x.backgroundColor === 'string')).toBe(true);
    world.open = false;
    const closed = render().findByType('Pressable' as never);
    const closedStyles = (closed.props.style as (s: { pressed: boolean }) => unknown[])({ pressed: true }).flat(Infinity).filter(Boolean) as Array<Record<string, unknown>>;
    expect(closedStyles.some((x) => x.borderRadius === 9)).toBe(true);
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
  test('folded, only the header is drawn', () => {
    world.open = false;
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    const root = render();
    expect(has(root, 'recap-tile')).toBe(true);
    expect(has(root, 'recap-bullet')).toBe(false);
  });

  test('the tile reads the note for the visit\'s starting point, and the screen is what asks for it', () => {
    render();
    expect(recapCalls[0]).toEqual({ id: 'c1', point: 1000 });
  });

  test('pressing the header flips the stored state', () => {
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    const root = render();
    TestRenderer.act(() => { root.findByProps({ accessibilityRole: 'button' }).props.onPress(); });
    expect(opened).toEqual([false]);
  });
});

describe('a reader who loses access to the session', () => {
  const update = (r: import('react-test-renderer').ReactTestRenderer) => TestRenderer.act(() => { r.update(<RecapTile conversationId="c1" visit={{ ...visit }} onJump={() => {}} onOpenPrompt={() => {}} />); });
  const mounted = (open: boolean) => {
    world.open = open;
    world.recap = note('ready', [bullet('did', 'ran the tests', 'm1', TODAY)]);
    let r!: import('react-test-renderer').ReactTestRenderer;
    TestRenderer.act(() => { r = TestRenderer.create(<RecapTile conversationId="c1" visit={visit} onJump={() => {}} onOpenPrompt={() => {}} />); });
    return r;
  };

  test('an open tile draws none of its bullets any more, and the tile goes', () => {
    const r = mounted(true);
    expect(has(r.root, 'recap-bullet')).toBe(true);
    world.lost = true;
    world.recap = undefined;
    update(r);
    expect(has(r.root, 'recap-bullet')).toBe(false);
    expect(has(r.root, 'recap-tile')).toBe(false);
  });

  test('a folded tile that drew the bullets goes too, so no press opens bullets the reader never saw', () => {
    const r = mounted(false);
    expect(has(r.root, 'recap-tile')).toBe(true);
    world.lost = true;
    world.recap = undefined;
    update(r);
    expect(has(r.root, 'recap-tile')).toBe(false);
  });

  test('what waits on the person stays, with no word about the note', () => {
    const r = mounted(true);
    world.lost = true;
    world.recap = undefined;
    world.waiting = [{ key: 'q1', question: 'Ship it?', conversationId: 'c1', kind: 'question' }];
    update(r);
    expect(has(r.root, 'recap-bullet')).toBe(false);
    expect(has(r.root, 'recap-status')).toBe(false);
    expect(has(r.root, 'recap-waiting-count')).toBe(true);
  });
});
