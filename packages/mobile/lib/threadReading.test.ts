import { describe, expect, test } from 'bun:test';
import { createThreadReader, TAIL_PX, threadLinkStep } from './threadReading';

function reader(active = true) {
  const marks: string[] = [];
  const update = createThreadReader((id) => marks.push(id));
  if (active) update({ active: true });
  return { marks, update };
}

describe('createThreadReader', () => {
  test('marks the newest reply at the tail once, then each newer one', () => {
    const { marks, update } = reader();
    update({ focused: true, placed: true, marker: 'a' });
    update({ offset: 20 });
    expect(marks).toEqual(['a']);
    update({ marker: 'b' });
    expect(marks).toEqual(['a', 'b']);
  });

  test('marks nothing while another screen or app is in front, and marks on return', () => {
    const { marks, update } = reader();
    update({ placed: true, marker: 'a' });
    expect(marks).toEqual([]);
    update({ focused: true });
    update({ active: false });
    update({ marker: 'b' });
    expect(marks).toEqual(['a']);
    update({ active: true });
    expect(marks).toEqual(['a', 'b']);
  });

  test('mounted behind another app, in the order the screen reports: nothing until it is in front', () => {
    const { marks, update } = reader(false);
    update({ placed: true, marker: 'newest' });
    update({ focused: true });
    update({ active: false });
    expect(marks).toEqual([]);
    update({ active: true });
    expect(marks).toEqual(['newest']);
  });

  test('marks nothing away from the tail, and marks on scrolling back', () => {
    const { marks, update } = reader();
    update({ focused: true, placed: true, offset: TAIL_PX, marker: 'a' });
    expect(marks).toEqual([]);
    update({ offset: TAIL_PX - 1 });
    expect(marks).toEqual(['a']);
  });

  test('a linked reply cached alone: the page lands, the list leaves the tail, nothing is marked', () => {
    const { marks, update } = reader();
    update({ focused: true, marker: 'target' });
    update({ marker: 'newest' });
    update({ offset: 2_000 });
    update({ placed: true });
    expect(marks).toEqual([]);
    update({ offset: 0 });
    expect(marks).toEqual(['newest']);
  });

  test('a link into a thread that fits the screen marks once placed', () => {
    const { marks, update } = reader();
    update({ focused: true, marker: 'newest' });
    expect(marks).toEqual([]);
    update({ placed: true });
    expect(marks).toEqual(['newest']);
  });
});

describe('threadLinkStep', () => {
  test('cached alone: waits at the tail, then jumps when the page moves it', () => {
    expect(threadLinkStep(0, true, undefined)).toEqual({ jump: false, done: false });
    expect(threadLinkStep(29, false, 0)).toEqual({ jump: true, done: true });
  });
  test('cached with a few newer replies: jumps, and again once the page lands', () => {
    expect(threadLinkStep(3, true, undefined)).toEqual({ jump: true, done: false });
    expect(threadLinkStep(29, false, 3)).toEqual({ jump: true, done: true });
  });
  test('fully cached: one jump', () => {
    expect(threadLinkStep(29, true, undefined)).toEqual({ jump: true, done: false });
    expect(threadLinkStep(29, false, 29)).toEqual({ jump: false, done: true });
  });
  test('not held yet, or gone: no jump', () => {
    expect(threadLinkStep(-1, true, undefined)).toEqual({ jump: false, done: false });
    expect(threadLinkStep(-1, false, undefined)).toEqual({ jump: false, done: true });
  });
});
