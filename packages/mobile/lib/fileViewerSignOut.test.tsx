// The hook the auth provider mounts: every way a session ends reaches the file viewer through it.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';

let closed = 0;
mock.module('./fileViewerConfig', () => ({ closeFileViewerForSignOut: () => { closed++; } }));

type Session = { trustedSubject: string | null; isLoading: boolean; isAuthenticated: boolean };
let TestRenderer: typeof import('react-test-renderer');
let useFileViewerSignOut: typeof import('./fileViewerSignOut').useFileViewerSignOut;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ useFileViewerSignOut } = await import('./fileViewerSignOut'));
});
beforeEach(() => { closed = 0; });

function Probe({ session }: { session: Session }) {
  useFileViewerSignOut(session);
  return null;
}
function mount(session: Session) {
  let renderer!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { renderer = TestRenderer.create(<Probe session={session} />); });
  return (next: Session) => TestRenderer.act(() => { renderer.update(<Probe session={next} />); });
}

const IN: Session = { trustedSubject: 'userA|s1', isLoading: false, isAuthenticated: true };
const OUT: Session = { trustedSubject: null, isLoading: false, isAuthenticated: false };

test('the session ending, by the button or by the server, closes the viewer once', () => {
  const update = mount(IN);
  expect(closed).toBe(0);
  update({ trustedSubject: null, isLoading: true, isAuthenticated: true }); // the sign-out is under way
  expect(closed).toBe(0);
  update(OUT);
  expect(closed).toBe(1);
  update({ ...OUT });
  expect(closed).toBe(1);
});

test('a launch that finds nobody signed in closes nothing, and neither does signing in', () => {
  const update = mount({ trustedSubject: null, isLoading: true, isAuthenticated: false });
  update(OUT);
  update(IN);
  expect(closed).toBe(0);
});

test('another account taking over closes it', () => {
  const update = mount(IN);
  update({ trustedSubject: 'userB|s9', isLoading: false, isAuthenticated: true });
  expect(closed).toBe(1);
});

test('the auth provider mounts the hook', () => {
  const source = readFileSync(join(import.meta.dir, 'auth.tsx'), 'utf8');
  expect(source).toContain("import { useFileViewerSignOut } from './fileViewerSignOut'");
  expect(source).toMatch(/useFileViewerSignOut\(\{ trustedSubject, isLoading, isAuthenticated \}\)/);
});
