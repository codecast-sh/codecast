// The strip's hook runs in the root layout, so a server error in its query must
// leave the app standing: on 2026-12-21 liveActivity:currentState passed
// Convex's read limit and the phone showed "Something went wrong" at launch.
import { expect, mock, test } from 'bun:test';
import React from 'react';

(globalThis as Record<string, unknown>).__DEV__ = false;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let answer: unknown;
let started: unknown[] = [];
// convex's own contract: useQuery re-throws a terminal error, useQueries returns it.
mock.module('convex/react', () => ({
  useMutation: () => async () => {},
  useQuery: () => { if (answer instanceof Error) throw answer; return answer; },
  useQueries: (queries: Record<string, unknown>) => ('value' in queries ? { value: answer } : {}),
}));
mock.module('@codecast/convex/convex/_generated/api', async () => {
  const { anyApi } = await import('convex/server');
  return { api: anyApi };
});
mock.module('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
mock.module('@/modules/codecast-live-activity', () => ({
  liveActivityNative: {
    environment: 'production',
    supportsPushToStart: false,
    addListener: () => ({ remove() {} }),
    isEnabled: () => true,
    activityIds: () => [],
    start: async (state: unknown) => void started.push(state),
  },
}));
mock.module('@/lib/auth', () => ({ useAuth: () => ({ isAuthenticated: true }) }));

const { useLiveActivity } = await import('./useLiveActivity');
const { default: TestRenderer, act } = await import('react-test-renderer');

async function mount() {
  started = [];
  function App() {
    useLiveActivity();
    return React.createElement('app');
  }
  let tree: any;
  await act(async () => { tree = TestRenderer.create(React.createElement(App)); });
  const drawn = tree.toJSON();
  await act(async () => tree.unmount());
  return drawn;
}

test('a server error in the strip query leaves the app on screen', async () => {
  answer = new Error('[CONVEX Q(liveActivity:currentState)] Server Error');
  expect((await mount())?.type).toBe('app');
  expect(started).toEqual([]);
});

test('an answer that may start still starts the strip', async () => {
  answer = { may_start: true, has_push_to_start: false, state: { headline: 'Hi' } };
  expect((await mount())?.type).toBe('app');
  expect(started).toEqual([{ headline: 'Hi' }]);
});
