// What covers the conversation screen takes its voice with it, and a short
// sheet that leaves the Stop pill in reach does not.
import { beforeAll, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';

let TestRenderer: typeof import('react-test-renderer');
let cover: typeof import('./cover');
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  cover = await import('./cover');
});

function Cover({ on }: { on: boolean }) {
  cover.useReadAloudCover(on);
  return null;
}

test('a cover coming up stops the voice once, and it going away stops nothing more', async () => {
  const stops: string[] = [];
  const release = cover.bindReadAloudCover(() => void stops.push('stop'));
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Cover on={false} />); });
  expect(stops).toEqual([]);
  await TestRenderer.act(async () => r.update(<Cover on />));
  expect(stops).toEqual(['stop']);
  await TestRenderer.act(async () => r.update(<Cover on />));
  expect(stops).toEqual(['stop']);
  await TestRenderer.act(async () => r.update(<Cover on={false} />));
  expect(stops).toEqual(['stop']);
  await TestRenderer.act(async () => r.update(<Cover on />));
  expect(stops).toEqual(['stop', 'stop']);
  r.unmount();
  release();
});

test('a cover that is up with no screen to bind it asks nothing, and a released binding is gone', async () => {
  const stops: string[] = [];
  const release = cover.bindReadAloudCover(() => void stops.push('stop'));
  release();
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Cover on />); });
  expect(stops).toEqual([]);
  r.unmount();
});

test('a screen that took the binding over is not unbound by the one it replaced', async () => {
  const stops: string[] = [];
  const first = cover.bindReadAloudCover(() => void stops.push('first'));
  const second = cover.bindReadAloudCover(() => void stops.push('second'));
  first();
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Cover on />); });
  expect(stops).toEqual(['second']);
  r.unmount();
  second();
});

test('going back from a second conversation leaves the first one bound, though both hand over the same function', async () => {
  const stops: string[] = [];
  const stop = () => void stops.push('stop');
  const under = cover.bindReadAloudCover(stop);
  const top = cover.bindReadAloudCover(stop);
  top();
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Cover on />); });
  expect(stops).toEqual(['stop']);
  r.unmount();
  under();
});

// The covers are the drawer, the full-screen views, the message navigator and
// the image viewer. The short sheets stay out: the reply's own menu holds
// "Stop reading", so closing the voice under it would be absurd.
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', '..', rel), 'utf8');
test('the drawer, the navigator, the image viewer and the full-screen views are covers', () => {
  for (const rel of ['components/inbox/ConversationSlideOut.tsx', 'components/session/MessageNavigatorSheet.tsx', 'components/ImageGallery.tsx']) {
    expect(read(rel)).toContain('useReadAloudCover(');
  }
  const screen = read('app/session/[id].tsx');
  expect((screen.match(/useReadAloudCover\(/g) ?? []).length).toBe(4);
});

test('the short sheets over the screen are not covers', () => {
  for (const rel of ['components/session/SessionActionsSheet.tsx', 'components/session/AskSessionSheet.tsx', 'components/session/RenameSessionSheet.tsx', 'components/session/RepoIconSheet.tsx', 'components/ActionSheet.tsx']) {
    let text = '';
    try { text = read(rel); } catch { continue; }
    expect(text).not.toContain('useReadAloudCover');
  }
});
