// CoverModal is Modal that stops a read-aloud's voice while it is up.
import { beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';

mock.module('react-native', () => ({ Modal: 'Modal' }));

let TestRenderer: typeof import('react-test-renderer');
let CoverModal: typeof import('./CoverModal').CoverModal;
let cover: typeof import('@/lib/readAloud/cover');
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ CoverModal } = await import('./CoverModal'));
  cover = await import('@/lib/readAloud/cover');
});

async function render(el: React.ReactElement) {
  const stops: string[] = [];
  const release = cover.bindReadAloudCover(() => void stops.push('stop'));
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(el); });
  return { r, stops, done: () => { r.unmount(); release(); } };
}

test('a modal that is up stops the voice, and one that is not does not', async () => {
  const a = await render(<CoverModal visible={false} />);
  expect(a.stops).toEqual([]);
  await TestRenderer.act(async () => a.r.update(<CoverModal visible />));
  expect(a.stops).toEqual(['stop']);
  a.done();
});

test('visible left out means it is up', async () => {
  const a = await render(<CoverModal animationType="slide" />);
  expect(a.stops).toEqual(['stop']);
  a.done();
});

test('it draws a Modal with the props it was given', async () => {
  const a = await render(<CoverModal visible transparent animationType="fade" />);
  const modal = a.r.root.findAll((n) => n.type === ('Modal' as never))[0]!;
  expect(modal.props).toMatchObject({ visible: true, transparent: true, animationType: 'fade' });
  a.done();
});
