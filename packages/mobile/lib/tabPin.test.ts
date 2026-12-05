import { describe, expect, test } from 'bun:test';
import { pinnedTabLabel, togglePinnedTab } from './tabPin';

describe('pinnedTabLabel', () => {
  test('first word of the title', () => {
    expect(pinnedTabLabel('Calendar access at sign-in')).toBe('Calendar');
  });
  test('cuts a long word to the bar width', () => {
    expect(pinnedTabLabel('Reconciliation of rows')).toBe('Reconcil');
  });
  test('drops trailing punctuation', () => {
    expect(pinnedTabLabel('Deploy: fix it')).toBe('Deploy');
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
});
