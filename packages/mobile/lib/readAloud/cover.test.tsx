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

// Every Modal goes through components/CoverModal (lib/readAloud/modalGuard.test.ts
// holds that), and the drawer, which is no Modal, calls the hook itself.
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', '..', rel), 'utf8');
test('the drawer is a cover', () => {
  expect(read('components/inbox/ConversationSlideOut.tsx')).toContain('useReadAloudCover(open)');
});

test('the reply menu row that stops the voice is flagged, so the popup that holds it leaves the voice going', () => {
  expect(read('lib/readAloud/sheetItem.ts')).toContain('stopsReading: true');
  expect(read('components/PopupHost.tsx')).toContain('useReadAloudCover(!popupKeepsVoice(popup))');
});

test('a cover that is up is counted until it goes, and whoever asks is told when that changes', async () => {
  // What the tests above unmounted has let go by now.
  await TestRenderer.act(async () => {});
  const seen: boolean[] = [];
  const off = cover.subscribeReadAloudCover(() => void seen.push(cover.readAloudCovered()));
  expect(cover.readAloudCovered()).toBe(false);
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Cover on={false} />); });
  expect(cover.readAloudCovered()).toBe(false);
  await TestRenderer.act(async () => r.update(<Cover on />));
  expect(cover.readAloudCovered()).toBe(true);
  await TestRenderer.act(async () => r.update(<Cover on={false} />));
  expect(cover.readAloudCovered()).toBe(false);
  await TestRenderer.act(async () => r.update(<Cover on />));
  await TestRenderer.act(async () => r.unmount());
  expect(cover.readAloudCovered()).toBe(false);
  expect(seen).toEqual([true, false, true, false]);
  off();
});

test('two covers at once keep the screen covered until both are gone', async () => {
  let a!: import('react-test-renderer').ReactTestRenderer;
  let b!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { a = TestRenderer.create(<Cover on />); });
  await TestRenderer.act(async () => { b = TestRenderer.create(<Cover on />); });
  await TestRenderer.act(async () => a.unmount());
  expect(cover.readAloudCovered()).toBe(true);
  await TestRenderer.act(async () => b.unmount());
  expect(cover.readAloudCovered()).toBe(false);
});

test('a cover the system draws is up until it closes, however it closes', async () => {
  let close!: () => void;
  cover.coverWhile(new Promise<void>((res) => (close = res)));
  expect(cover.readAloudCovered()).toBe(true);
  close();
  await Promise.resolve();
  await Promise.resolve();
  expect(cover.readAloudCovered()).toBe(false);
  let fail!: (e: Error) => void;
  cover.coverWhile(new Promise<void>((_, rej) => (fail = rej)));
  expect(cover.readAloudCovered()).toBe(true);
  fail(new Error('closed badly'));
  await Promise.resolve();
  await Promise.resolve();
  expect(cover.readAloudCovered()).toBe(false);
});

test('the in-app browser and the share sheet are covers while they are open', () => {
  expect(read('lib/links.ts')).toContain('coverWhile(closed)');
  expect(read('lib/shareLink.ts')).toContain('coverWhile(closed)');
});
