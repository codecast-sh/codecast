import { describe, expect, test } from 'bun:test';
import { invertedIndexOf, planMessageJump } from './scrollToMessage';

const window = ['m1', 'm2', 'm3', 'm4'].map((_id) => ({ _id }));

describe('planMessageJump', () => {
  test('a loaded message scrolls to its place in the inverted list', () => {
    expect(planMessageJump(window, 'm4')).toEqual({ kind: 'scroll', index: 0 });
    expect(planMessageJump(window, 'm1')).toEqual({ kind: 'scroll', index: 3 });
    expect(planMessageJump(window, 'm2')).toEqual({ kind: 'scroll', index: 2 });
  });

  test('a message outside the window loads one around its known timestamp', () => {
    expect(planMessageJump(window, 'old', (id) => (id === 'old' ? 1234 : undefined))).toEqual({ kind: 'load', timestamp: 1234 });
  });

  test('an outside message the store has not seen loads by id', () => {
    // An assistant message an answer cites: the navigator only keeps user messages.
    expect(planMessageJump(window, 'old', () => undefined)).toEqual({ kind: 'load' });
    expect(planMessageJump(window, 'old')).toEqual({ kind: 'load' });
  });

  test('a loaded message never loads a window, whatever the caller knows of it', () => {
    expect(planMessageJump(window, 'm2', () => 99).kind).toBe('scroll');
  });

  test('an empty window loads', () => {
    expect(planMessageJump([], 'm1')).toEqual({ kind: 'load' });
  });

  test('a timestamp of 0 is a timestamp', () => {
    expect(planMessageJump(window, 'old', () => 0)).toEqual({ kind: 'load', timestamp: 0 });
  });
});

describe('invertedIndexOf', () => {
  test('is -1 for a message that is not loaded', () => {
    expect(invertedIndexOf(window, 'zzz')).toBe(-1);
  });
});
