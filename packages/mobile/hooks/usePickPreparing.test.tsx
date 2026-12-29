import { expect, test } from 'bun:test';
import React from 'react';
import { PICKER_COVERS_MS, usePickPreparing } from './usePickPreparing';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = await import('react-test-renderer');
const covered = () => act(async () => { await new Promise((r) => setTimeout(r, PICKER_COVERS_MS + 50)); });

function mount() {
  const seen = { now: null as unknown as ReturnType<typeof usePickPreparing> };
  const Probe = () => { seen.now = usePickPreparing(); return null; };
  act(() => { create(<Probe />); });
  return seen;
}

test('is preparing from when the picker covers the composer until the photos arrive', async () => {
  const s = mount();
  const pick = Promise.withResolvers<string[]>();
  const result = s.now.whilePreparing(pick.promise);
  expect(s.now.preparing).toEqual([]);
  await covered();
  expect(s.now.preparing).toHaveLength(1);
  await act(async () => { pick.resolve(['a']); await result; });
  expect(await result).toEqual(['a']);
  expect(s.now.preparing).toEqual([]);
});

test('a cancelled pick attaches nothing when it arrives, and leaves a newer one preparing', async () => {
  const s = mount();
  const first = Promise.withResolvers<string[]>();
  const firstResult = s.now.whilePreparing(first.promise);
  await covered();
  act(() => s.now.cancelPreparing(s.now.preparing[0]));
  expect(s.now.preparing).toEqual([]);
  void s.now.whilePreparing(new Promise(() => {}));
  await covered();
  await act(async () => { first.resolve(['a']); await firstResult; });
  expect(await firstResult).toBeNull();
  expect(s.now.preparing).toHaveLength(1);
});

test('a second pick, cancelled in the picker, leaves the first loading and attaching', async () => {
  const s = mount();
  const first = Promise.withResolvers<string[]>();
  const second = Promise.withResolvers<string[]>();
  const firstResult = s.now.whilePreparing(first.promise);
  await covered();
  const secondResult = s.now.whilePreparing(second.promise);
  await covered();
  expect(s.now.preparing).toHaveLength(2);
  await act(async () => { second.resolve([]); await secondResult; });
  expect(s.now.preparing).toHaveLength(1);
  await act(async () => { first.resolve(['a']); await firstResult; });
  expect(await firstResult).toEqual(['a']);
  expect(s.now.preparing).toEqual([]);
});
