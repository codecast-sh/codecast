import { describe, expect, test } from 'bun:test';
import { PRIORITIES_PIN, pinFace, pinnedTabLabel, tabPinOf, togglePinnedTab } from './tabPin';

describe('pinnedTabLabel', () => {
  test('first word of the title', () => {
    expect(pinnedTabLabel('Calendar access at sign-in')).toBe('Calendar');
  });
  test('cuts a long word to the bar width', () => {
    expect(pinnedTabLabel('Reconciliation of rows')).toBe('Reconcil');
  });
  test('drops trailing punctuation', () => {
    expect(pinnedTabLabel('Ship: fix it')).toBe('Ship');
  });
  test('falls back when there is no title', () => {
    expect(pinnedTabLabel(undefined)).toBe('Pinned');
    expect(pinnedTabLabel('   ')).toBe('Pinned');
  });
});

describe('togglePinnedTab', () => {
  test('pins, replaces and clears', () => {
    expect(togglePinnedTab(null, 'a')).toBe('a');
    expect(togglePinnedTab('a', 'b')).toBe('b');
    expect(togglePinnedTab('a', 'a')).toBeNull();
  });
  test('the Priorities list and a conversation share the one slot', () => {
    expect(togglePinnedTab('conv-1', PRIORITIES_PIN)).toBe(PRIORITIES_PIN);
    expect(togglePinnedTab(PRIORITIES_PIN, 'conv-1')).toBe('conv-1');
    expect(togglePinnedTab(PRIORITIES_PIN, PRIORITIES_PIN)).toBeNull();
  });
});

describe('tabPinOf and pinFace', () => {
  test('reads the stored value as the list, a conversation or nothing', () => {
    expect(tabPinOf(PRIORITIES_PIN)).toEqual({ kind: 'priorities' });
    expect(tabPinOf('conv-1')).toEqual({ kind: 'session', id: 'conv-1' });
    expect(tabPinOf(null)).toBeNull();
    expect(tabPinOf('')).toBeNull();
  });
  test('draws the list as Priorities and a conversation by its title', () => {
    expect(pinFace({ kind: 'priorities' }, null)).toEqual({ label: 'Priorities', icon: 'bullseye', a11y: 'Priorities' });
    expect(pinFace({ kind: 'session', id: 'c' }, 'Calendar access')).toEqual({ label: 'Calendar', icon: 'thumb-tack', a11y: 'Pinned: Calendar access' });
    expect(pinFace({ kind: 'session', id: 'c' }, null).a11y).toBe('Pinned conversation');
  });
});
