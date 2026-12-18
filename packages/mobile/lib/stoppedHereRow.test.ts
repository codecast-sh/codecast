import { describe, expect, test } from 'bun:test';
import { stoppedListIndex } from './stoppedHereRow';

// Four rows, oldest first: 0 1 2 3. The list is inverted, so list index 0 is row 3.
describe('stoppedListIndex', () => {
  const rows = (hidden: number[]) => (listIndex: number) => !hidden.includes(3 - listIndex);

  test('sits on the first row after the stop when it draws', () => {
    expect(stoppedListIndex(2, 4, rows([]))).toBe(1); // row 2 is list index 1
  });

  test('moves to the first row that draws when the one after the stop is folded away', () => {
    expect(stoppedListIndex(2, 4, rows([2]))).toBe(0); // row 3, list index 0
    expect(stoppedListIndex(1, 4, rows([1, 2]))).toBe(0);
  });

  test('draws no line when every row from the stop is folded away, or there is no stop', () => {
    expect(stoppedListIndex(2, 4, rows([2, 3]))).toBe(-1);
    expect(stoppedListIndex(-1, 4, rows([]))).toBe(-1);
  });
});
