import { describe, expect, test } from 'bun:test';
import { openingAgent } from './compose';

const hosted = { id: 'codecast', hosted: true };
const claude = { id: 'claude' };
const codex = { id: 'codex' };

describe('openingAgent', () => {
  test('a shared image opens on the first agent that takes images', () => {
    expect(openingAgent('codecast', [hosted, claude, codex], true)).toBe('claude');
  });
  test('without images the default stands', () => {
    expect(openingAgent('codecast', [hosted, claude], false)).toBe('codecast');
  });
  test('a default that takes images stands', () => {
    expect(openingAgent('codex', [claude, codex, hosted], true)).toBe('codex');
  });
  test('with no other agent it stays on the assistant', () => {
    expect(openingAgent('codecast', [hosted], true)).toBe('codecast');
  });
});
