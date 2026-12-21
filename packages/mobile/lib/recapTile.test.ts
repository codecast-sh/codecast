// The phone's tile logic that is not the web's (lib/recapTile): which control a
// waiting item gets, the chip's time, and how the settings read. The rule for
// when the tile shows at all is the web's recapDue; the per-session override is
// proved here through it, in both directions, on the keys both apps share.
// Run: bun test lib/recapTile.test.ts
import { describe, expect, test } from 'bun:test';
import { recapDue, recapPrefsOf, sessionChoicePatch, type RecapClientUI } from '@codecast/web/lib/recapSetting';
import { promptMessageId, recapChipLabel, recapDefaultChoices, recapDefaultLabel, recapSessionValue, waitingAction, RECAP_SESSION_CHOICES } from './recapTile';

describe('what a waiting item offers', () => {
  test('a decision is answered by its own card, in place', () => {
    expect(waitingAction({ source: 'decide', decisionId: 'd1' })).toEqual({ kind: 'decision', decisionId: 'd1' });
  });
  test('a question or permission prompt, and a decision with no id, take the reader to the prompt', () => {
    expect(waitingAction({ source: 'ask' })).toEqual({ kind: 'prompt' });
    expect(waitingAction({ source: 'permission' })).toEqual({ kind: 'prompt' });
    expect(waitingAction({ source: 'decide' })).toEqual({ kind: 'prompt' });
  });
});

describe('where the open prompt is', () => {
  const messages = [
    { _id: 'm1', tool_calls: [{ id: 't1' }] },
    { _id: 'm2' },
    { _id: 'm3', tool_calls: [{ id: 't2' }, { id: 't3' }] },
  ];
  test('the message holding the question the session is parked on', () => {
    expect(promptMessageId(messages, 't3')).toBe('m3');
    expect(promptMessageId(messages, 't1')).toBe('m1');
  });
  test('none when the window does not hold it, or there is no question', () => {
    expect(promptMessageId(messages, 'gone')).toBeUndefined();
    expect(promptMessageId(messages, undefined)).toBeUndefined();
    expect(promptMessageId([], 't1')).toBeUndefined();
  });
});

describe('the chip label', () => {
  const at = new Date(2026, 11, 18, 14, 5).getTime();
  test('the clock today, the date and the clock before, from the `now` it is given', () => {
    expect(recapChipLabel(at, at + 60_000)).toMatch(/2:05/);
    const earlier = recapChipLabel(at, new Date(2026, 11, 20, 9, 0).getTime());
    expect(earlier).toMatch(/Dec/);
    expect(earlier).toMatch(/18/);
    expect(earlier).toMatch(/2:05/);
  });
});

describe('the per-session choice beats the default, both ways, through the web rule', () => {
  const visit = (new_count: number) => ({ new_count, more: false });
  const due = (ui: RecapClientUI, count: number) => recapDue(recapPrefsOf(ui, 'c1'), visit(count));
  // The phone writes through the same patch the web does.
  const choose = (ui: RecapClientUI, choice: 'default' | 'always' | 'off'): RecapClientUI => ({ ...ui, ...sessionChoicePatch(ui, 'c1', choice) });

  test('off for the session hides what the default shows', () => {
    const ui = choose({ recap_mode: 'always' }, 'off');
    expect(due(ui, 50)).toBe(false);
    expect(due(choose(ui, 'default'), 50)).toBe(true);
  });
  test('always for the session shows what the default hides', () => {
    const ui = choose({ recap_mode: 'off' }, 'always');
    expect(due(ui, 1)).toBe(true);
    expect(due(choose(ui, 'default'), 1)).toBe(false);
  });
  test('a person who never chose gets the tile from ten new', () => {
    expect(due({}, 9)).toBe(false);
    expect(due({}, 10)).toBe(true);
  });
});

describe('how the settings read', () => {
  test('the session row says its own choice, or what the default does', () => {
    expect(recapSessionValue(recapPrefsOf({ recap_sessions: { c1: 'always' } }, 'c1'))).toBe('Always');
    expect(recapSessionValue(recapPrefsOf({ recap_sessions: { c1: 'off' } }, 'c1'))).toBe('Off');
    expect(recapSessionValue(recapPrefsOf({}, 'c1'))).toBe('Default: From 10 new');
    expect(recapSessionValue(recapPrefsOf({ recap_mode: 'off' }, 'c1'))).toBe('Default: Off');
    expect(RECAP_SESSION_CHOICES.map((c) => c.value)).toEqual(['default', 'always', 'off']);
  });

  test('the default menu offers always, each count, off, and marks the one in force', () => {
    const choices = recapDefaultChoices('min', 10);
    expect(choices.map((c) => c.label)).toEqual(['Always', 'From 5 new', 'From 10 new', 'From 20 new', 'From 50 new', 'Off']);
    expect(choices.filter((c) => c.selected).map((c) => c.label)).toEqual(['From 10 new']);
    expect(recapDefaultChoices('always', 10).find((c) => c.selected)?.label).toBe('Always');
    expect(recapDefaultChoices('off', 10).find((c) => c.selected)?.label).toBe('Off');
    // A count set on the web that the phone does not list is kept, in order.
    expect(recapDefaultChoices('min', 12).map((c) => c.label)).toContain('From 12 new');
    expect(recapDefaultLabel('min', 12)).toBe('From 12 new');
  });
});
