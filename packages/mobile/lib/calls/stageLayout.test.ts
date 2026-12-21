import { describe, expect, test } from 'bun:test';
import { stageGrid, stageMode } from './stageLayout';

const PHONE = { width: 370, height: 560 };

describe('stageGrid', () => {
  test('one person fills the stage', () => {
    const g = stageGrid(1, PHONE);
    expect(g.cols).toBe(1);
    expect(g.tile.width).toBe(370);
    expect(g.tile.height).toBe(560);
  });

  test('two people stack on a portrait phone instead of two thin columns', () => {
    const g = stageGrid(2, PHONE);
    expect(g.cols).toBe(1);
    expect(g.rows).toBe(2);
    expect(g.tile.width).toBe(370);
    expect(g.tile.height).toBe(276);
  });

  test('four people make a two by two grid', () => {
    const g = stageGrid(4, PHONE);
    expect(g.cols).toBe(2);
    expect(g.rows).toBe(2);
  });

  test('a short stage never makes a tile wider than the clamp', () => {
    const g = stageGrid(1, { width: 370, height: 120 });
    expect(g.tile.width / g.tile.height).toBeLessThanOrEqual(1.91);
  });

  test('every tile fits inside the box', () => {
    for (let n = 1; n <= 9; n++) {
      const g = stageGrid(n, PHONE);
      expect(g.cols * g.tile.width + (g.cols - 1) * 8).toBeLessThanOrEqual(PHONE.width);
      expect(g.rows * g.tile.height + (g.rows - 1) * 8).toBeLessThanOrEqual(PHONE.height);
    }
  });
});

describe('stageMode', () => {
  test('alone with nobody else', () => {
    expect(stageMode({ focusId: null, screenId: null, remoteIds: [] })).toEqual({ kind: 'alone' });
  });
  test('a shared screen owns the stage', () => {
    expect(stageMode({ focusId: null, screenId: 'a', remoteIds: ['a'] })).toEqual({ kind: 'focus', id: 'a', screen: true });
  });
  test('a tapped face outranks the screen', () => {
    expect(stageMode({ focusId: 'b', screenId: 'a', remoteIds: ['a', 'b'] })).toEqual({ kind: 'focus', id: 'b', screen: false });
  });
  test('a focus on somebody who left falls back to the grid', () => {
    expect(stageMode({ focusId: 'gone', screenId: null, remoteIds: ['a'] })).toEqual({ kind: 'grid' });
  });
});
