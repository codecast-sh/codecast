// The phone's controls for sessions without memory, drawn over host stand-ins for React Native: the sheet's switch (off by default, its
// line follows the agent, a tap opens the full words, a machine that does not report support is named), the create's arguments (the
// two switches are independent and No memory changes nothing about who sees the session), the header chip and the list row's mark.
// Run: cd packages/mobile && bun test components/session/noMemory.controls.test.tsx
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { readFileSync } from 'node:fs';
import { translate } from '@codecast/shared/i18n';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'), Switch: host('Switch'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({
  themedStyles: (build: (t: unknown) => unknown) => build(palette),
  useTheme: () => palette,
  chipShell: { maxWidth: 160, height: 22 }, chipQuiet: () => ({}), chipText: {}, CHROME_FONT_CAP: 1.2, CHIP_HEIGHT: 22,
  Spacing: new Proxy({}, { get: () => 8 }),
}));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@/components/settings/SettingsUI', () => ({ SettingsSwitch: host('SettingsSwitch') }));
const alerts: { title: string; message?: string }[] = [];
mock.module('@/components/marks', () => ({ SessionStatusMark: host('SessionStatusMark') }));
mock.module('@codecast/web/lib/sessionStatus', () => ({ sessionStatusOf: () => 'idle' }));
mock.module('@codecast/web/lib/decisionQueue', () => ({ pendingDecisionConvIds: () => new Set() }));
mock.module('@/lib/popups', () => ({ appAlert: (title: string, message?: string) => { alerts.push({ title, message }); }, showActionSheet: () => {} }));
let LOCALE = 'en';
mock.module('@codecast/web/hooks/useI18n', () => ({ useI18n: () => ({ locale: LOCALE, t: (m: string, v?: Record<string, unknown>) => translate(LOCALE as 'en', m, v as never) }), useT: () => (m: string, v?: Record<string, unknown>) => translate(LOCALE as 'en', m, v as never) }));
mock.module('@codecast/web/hooks/useTemporarySessions', () => ({ useTemporaryDeleteWords: () => 'Delete after 1 hour idle' }));
mock.module('./temporaryControls', () => ({}));
let state: any;
mock.module('@codecast/web/store/inboxStore', () => {
  const listeners = new Set<() => void>();
  const useInboxStore: any = (selector: (s: any) => unknown) => React.useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => selector(state));
  useInboxStore.getState = () => state;
  return { useInboxStore, railRowPlacement: () => ({}) };
});

let TestRenderer: typeof import('react-test-renderer');
let NewSessionNoMemoryRow: typeof import('./NewSessionNoMemoryRow').NewSessionNoMemoryRow;
let NewSessionSwitchRow: typeof import('./NewSessionSwitchRow').NewSessionSwitchRow;
let NewSessionSwitchRows: typeof import('./NewSessionSwitchRows').NewSessionSwitchRows;
let NoMemoryChip: typeof import('./NoMemoryChip').NoMemoryChip;
let NoMemoryRowMark: typeof import('../inbox/RowStatusMark').NoMemoryRowMark;
let launchSwitchArgs: typeof import('./launchSwitches').launchSwitchArgs;
let ContextRowSlot: typeof import('./NewSessionSwitchRows').ContextRowSlot;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ NewSessionNoMemoryRow } = await import('./NewSessionNoMemoryRow'));
  ({ NewSessionSwitchRows, ContextRowSlot } = await import('./NewSessionSwitchRows'));
  ({ NewSessionSwitchRow } = await import('./NewSessionSwitchRow'));
  ({ NoMemoryChip } = await import('./NoMemoryChip'));
  ({ NoMemoryRowMark } = await import('../inbox/RowStatusMark'));
  ({ launchSwitchArgs } = await import('./launchSwitches'));
});
beforeEach(() => { alerts.length = 0; LOCALE = 'en'; state = { sessions: {}, conversations: {}, temporarySessions: {}, temporarySettings: null, machineRoster: [], machineRosterLive: false }; });

type Inst = import('react-test-renderer').ReactTestInstance;
const RNTextProbe = () => React.createElement('View', { testID: 'context-row' });
const textOf = (n: Inst): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const byId = (root: Inst, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
function render(el: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(el); });
  return r;
}
const press = (n: Inst) => TestRenderer.act(() => { n.props.onPress(); });
const ID = 'k17nomemoryconversationid0000000';

describe('the sheet\'s No memory switch', () => {
  test('off by default it shows the label alone, and pressing it reports the pick', () => {
    const seen: boolean[] = [];
    const r = render(<NewSessionNoMemoryRow value={false} onValueChange={(v) => seen.push(v)} agentType="claude" />);
    expect(textOf(byId(r.root, 'new-session-no-memory')[0])).toBe('No memory');
    expect(byId(r.root, 'no-memory-line')).toHaveLength(0);
    const sw = r.root.findAllByType('SettingsSwitch' as never)[0];
    TestRenderer.act(() => { sw.props.onValueChange(true); });
    expect(seen).toEqual([true]);
  });

  test('on, one short line says what is off for the agent picked and that it is not a sandbox, and a change of agent changes it', () => {
    const lineFor = (agent: string) => textOf(byId(render(<NewSessionNoMemoryRow value onValueChange={() => {}} agentType={agent} />).root, 'no-memory-line')[0]);
    expect(lineFor('claude_code')).toBe("Claude's own notes are off. Not a sandbox.");
    expect(lineFor('codex')).toBe("Codex's own notes are off. Not a sandbox.");
    expect(lineFor('cursor')).toBe("Cursor's own notes are not turned off. Not a sandbox.");
  });

  test('a tap on the line opens the full words, which name what is and is not covered', () => {
    const r = render(<NewSessionNoMemoryRow value onValueChange={() => {}} agentType="codex" />);
    press(byId(r.root, 'no-memory-line')[0]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toBe('No memory');
    expect(alerts[0].message).toContain('Codex neither reads its memories nor makes new ones from this session.');
    expect(alerts[0].message).toContain('AGENTS.md still loads.');
    expect(alerts[0].message).toContain('This is not a sandbox.');
  });

  test('the words read in Simplified Chinese', () => {
    LOCALE = 'zh-CN';
    const r = render(<NewSessionNoMemoryRow value onValueChange={() => {}} agentType="codex" />);
    expect(textOf(byId(r.root, 'new-session-no-memory')[0])).toContain('无记忆');
    expect(textOf(byId(r.root, 'no-memory-line')[0])).toBe('Codex 自己的笔记已关闭。这不是沙箱。');
  });

  // The roster comes through the real hook and the shared selector, as on web: a persisted roster says nothing, a live one names the
  // machine the sheet will send to when its row does not report support, and nothing is claimed for a machine it does not hold.
  test('a machine that does not report support is named once the roster is live, and one that does is not', () => {
    const lacking = { device_id: 'd1', display_name: 'Studio', settings: {} };
    const note = (deviceId: string | null, value = true) => byId(render(<NewSessionNoMemoryRow value={value} onValueChange={() => {}} agentType="claude" deviceId={deviceId} />).root, 'no-memory-machine');
    state.machineRoster = [lacking, { device_id: 'd2', display_name: 'Mini', settings: { no_memory_launch: true } }];
    state.machineRosterLive = false;
    expect(note('d1')).toHaveLength(0);
    state.machineRosterLive = true;
    expect(textOf(note('d1')[0])).toBe('Studio does not report support for this yet. Update Codecast there.');
    expect(note('d2')).toHaveLength(0);
    expect(note('unknown')).toHaveLength(0);
    expect(note(null)).toHaveLength(0);
    expect(note('d1', false)).toHaveLength(0);
  });

  test('a machine with no name is "That machine", never its raw id', () => {
    state.machineRoster = [{ device_id: 'dev-9f3a', settings: {} }];
    state.machineRosterLive = true;
    expect(textOf(byId(render(<NewSessionNoMemoryRow value onValueChange={() => {}} agentType="claude" deviceId="dev-9f3a" />).root, 'no-memory-machine')[0])).toBe('That machine does not report support for this yet. Update Codecast there.');
  });

  test('it sits after Temporary, and each switch writes its own value', () => {
    const calls: string[] = [];
    const launch = { temporary: false, setTemporary: (v: boolean) => calls.push(`temporary ${v}`), noMemory: false, setNoMemory: (v: boolean) => calls.push(`noMemory ${v}`) };
    const r = render(<NewSessionSwitchRows launch={launch} agentType="claude" />);
    const switches = r.root.findAllByType('SettingsSwitch' as never);
    expect(switches).toHaveLength(2);
    TestRenderer.act(() => { switches[0].props.onValueChange(true); switches[1].props.onValueChange(true); });
    expect(calls).toEqual(['temporary true', 'noMemory true']);
  });
});

describe('the switches of the sheet', () => {
  test('one row draws them all: the label gives way and the switch stays whole at the right edge', () => {
    const sheet = readFileSync(`${import.meta.dir}/NewSessionSheet.tsx`, 'utf8');
    expect(sheet).toContain('<NewSessionSwitchRow label="Isolated worktree"');
    expect(sheet).not.toContain('<SettingsSwitch');
    const launch = { temporary: false, setTemporary: () => {}, noMemory: false, setNoMemory: () => {} };
    const r = render(<><NewSessionSwitchRow label="Isolated worktree" value={false} onValueChange={() => {}} /><NewSessionSwitchRows launch={launch} agentType="claude" /></>);
    const switches = r.root.findAllByType('SettingsSwitch' as never);
    expect(switches.map((s) => s.props.accessibilityLabel)).toEqual(['Isolated worktree', 'Delete after 1 hour idle', 'No memory']);
    for (const s of switches) {
      const slot = s.parent!;
      const row = slot.parent!;
      expect(slot.props.style.flexShrink).toBe(0);
      expect([row.props.style].flat()[0]).toMatchObject({ flexDirection: 'row', justifyContent: 'space-between' });
      expect((row.children[0] as Inst).props.style.flexShrink).toBe(1);
    }
  });
});

describe('what the create carries', () => {
  // The create reads no store: it is bound to what the person launched with, so it carries the flag whatever the stub row is at a retry,
  // and only an explicit withMemory (the press of "Start with memory") leaves it off.
  test('neither, either or both: the two are independent', () => {
    expect(launchSwitchArgs({ temporary: false, noMemory: false }, false)).toEqual({});
    expect(launchSwitchArgs({ temporary: true, noMemory: false }, false)).toEqual({ private: true });
    expect(launchSwitchArgs({ temporary: false, noMemory: true }, false)).toEqual({ no_memory: true });
    expect(launchSwitchArgs({ temporary: true, noMemory: true }, false)).toEqual({ private: true, no_memory: true });
  });
  test('No memory changes nothing about who sees the session', () => {
    expect(launchSwitchArgs({ temporary: false, noMemory: true }, true)).toEqual({ team_visibility: 'summary', no_memory: true });
    expect(launchSwitchArgs({ temporary: false, noMemory: false }, true)).toEqual({ team_visibility: 'summary' });
  });
  test('it asks for no memory whatever the store holds, and only withMemory takes it off', () => {
    for (const rows of [{}, { 'stub-no-memory': { _id: 'stub-no-memory' } }, { 'stub-no-memory': { _id: 'stub-no-memory', no_memory: true } }]) {
      state.sessions = rows;
      expect(launchSwitchArgs({ temporary: false, noMemory: true }, false)).toEqual({ no_memory: true });
    }
    expect(launchSwitchArgs({ temporary: false, noMemory: true }, false, true)).toEqual({});
    expect(launchSwitchArgs({ temporary: true, noMemory: true }, true, true)).toEqual({ private: true });
  });
  // A source-text check, on purpose: NewSessionSheet is an 850-line screen over a dozen hooks and native pickers, and a mount costs more
  // than it proves. What it stands for is covered by behavior above and in refusedCreate.test.ts (the create's arguments read from the
  // stub, and the press that drops the mark, through the real store). This pins only that the sheet calls them, and in this order.
  test('the sheet builds its create from them, and flags the stub so the mark and a heal carry it', () => {
    const sheet = readFileSync(`${import.meta.dir}/NewSessionSheet.tsx`, 'utf8');
    expect(sheet).toContain('...launchSwitchArgs(launch, shareSummary, withMemory),');
    expect(sheet).toContain('<ContextRowSlot launch={launch}><SettingRow label="Context"');
    expect(sheet).toContain('if (launch.noMemory) store.setStubNoMemory(stubId, true);');
    expect(sheet.indexOf('store.setStubNoMemory(stubId, true)')).toBeLessThan(sheet.indexOf('started.materialize()'));
    expect(sheet).toContain('<NewSessionSwitchRows launch={launch}');
  });
});

describe("the sheet's Context row", () => {
  // The daemon gives a session without memory no recent sessions (no-memory.md NM5), so the row is absent while the switch is on, and back
  // (the pick is in the sheet's own state, untouched here) when it goes off.
  test('is drawn with the switch off, absent with it on, and back when it goes off again', () => {
    const row = (noMemory: boolean) => render(<ContextRowSlot launch={{ noMemory }}><RNTextProbe /></ContextRowSlot>);
    expect(byId(row(false).root, 'context-row')).toHaveLength(1);
    expect(byId(row(true).root, 'context-row')).toHaveLength(0);
    expect(byId(row(false).root, 'context-row')).toHaveLength(1);
  });
});

describe('where the marks are drawn', () => {
  // Source text, on purpose: the session screen (app/session/[id].tsx, 6,500 lines) and the list row are whole screens, too costly to mount
  // here. The chip and the mark themselves are rendered and pressed above; this pins only that the two places draw them.
  test('the session screen draws the chip in its header row, and the list row draws the mark', () => {
    const screen = readFileSync(`${import.meta.dir}/../../app/session/[id].tsx`, 'utf8');
    expect(screen).toContain('<NoMemoryChip conversationId={String(conversation._id)} />');
    expect(screen.indexOf('<NoMemoryChip')).toBeGreaterThan(screen.indexOf('<TemporaryChip'));
    expect(readFileSync(`${import.meta.dir}/../SessionItem.tsx`, 'utf8')).toContain('<NoMemoryRowMark id={session._id}');
  });
});

describe('the header chip', () => {
  test('an ordinary session draws nothing; a flagged one, on its list row or its open page, draws the mark', () => {
    expect(render(<NoMemoryChip conversationId={ID} />).toJSON()).toBeNull();
    state.sessions = { [ID]: { _id: ID, agent_type: 'codex', no_memory: true } };
    expect(byId(render(<NoMemoryChip conversationId={ID} />).root, 'no-memory-chip')).toHaveLength(1);
    state.sessions = {};
    state.conversations = { [ID]: { _id: ID, agent_type: 'claude_code', no_memory: true } };
    expect(textOf(byId(render(<NoMemoryChip conversationId={ID} />).root, 'no-memory-chip')[0])).toBe('No memory');
    state.conversations = { [ID]: { _id: ID, agent_type: 'claude_code', no_memory: false } };
    expect(render(<NoMemoryChip conversationId={ID} />).toJSON()).toBeNull();
    expect(render(<NoMemoryChip conversationId={null} />).toJSON()).toBeNull();
  });
  test('a press says what it means for the agent the session runs on', () => {
    state.sessions = { [ID]: { _id: ID, agent_type: 'codex', no_memory: true } };
    press(byId(render(<NoMemoryChip conversationId={ID} />).root, 'no-memory-chip')[0]);
    expect(alerts[0].message).toContain('Codex neither reads its memories');
  });
});

describe('the list row\'s mark', () => {
  test('drawn for a flagged row only', () => {
    expect(render(<NoMemoryRowMark id={ID} color="c" />).toJSON()).toBeNull();
    state.sessions = { [ID]: { _id: ID, no_memory: true } };
    expect(render(<NoMemoryRowMark id={ID} color="c" />).root.findAllByType('FontAwesome' as never)[0].props.accessibilityLabel).toBe('No memory');
    LOCALE = 'zh-CN';
    expect(render(<NoMemoryRowMark id={ID} color="c" />).root.findAllByType('FontAwesome' as never)[0].props.accessibilityLabel).toBe('无记忆');
  });
});
