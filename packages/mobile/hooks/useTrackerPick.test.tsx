// The Tasks list's Tracker pick across workspaces: a switch keeps the tracker
// and drops the place; a remount, a key not known yet and the first key leave
// the pick as it is. The hook alone, over react-test-renderer.
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';

let TestRenderer: typeof import('react-test-renderer');
let useTrackerPick: typeof import('./useTrackerPick').useTrackerPick;
let store: typeof import('@codecast/web/store/inboxStore').useInboxStore;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useTrackerPick } = await import('./useTrackerPick'));
  ({ useInboxStore: store } = await import('@codecast/web/store/inboxStore'));
});

const loaded = (on: boolean) => TestRenderer.act(() => { store.setState({ clientStateInitialized: on }); });
beforeEach(() => loaded(true));

type Pick = { filter: string; scope: string };
function mount(key: string | null) {
  const out = { pick: { filter: '', scope: '' } as Pick, setPick: (_: Pick) => {} };
  function Probe({ workspace }: { workspace: string | null }) {
    const [pick, setPick] = useTrackerPick(workspace);
    out.pick = pick;
    out.setPick = setPick;
    return null;
  }
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<Probe workspace={key} />); });
  return {
    out,
    to: (next: string | null) => TestRenderer.act(() => r.update(<Probe workspace={next} />)),
    pick: (p: Pick) => TestRenderer.act(() => out.setPick(p)),
    unmount: () => TestRenderer.act(() => r.unmount()),
    remount: (next: string | null) => TestRenderer.act(() => { r = TestRenderer.create(<Probe workspace={next} />); }),
  };
}
const GH = { filter: 'github', scope: 'acme/api' };

describe('the Tracker pick when the workspace changes', () => {
  test('keeps the tracker and drops the place', () => {
    const s = mount('team:a');
    s.pick(GH);
    s.to('team:b');
    expect(s.out.pick).toEqual({ filter: 'github', scope: '' });
  });

  test('a place picked in the new workspace stays until that workspace changes again', () => {
    const s = mount('team:a');
    s.to('team:b');
    s.pick(GH);
    s.to('team:b');
    expect(s.out.pick).toEqual(GH);
    s.to('user:me');
    expect(s.out.pick).toEqual({ filter: 'github', scope: '' });
  });

  test('the same workspace keeps the place, on a new render and on a remount', () => {
    const s = mount('team:a');
    s.pick(GH);
    s.to('team:a');
    expect(s.out.pick).toEqual(GH);
    s.pick({ filter: 'github', scope: 'acme/web' });
    s.unmount();
    s.remount('team:a');
    // A fresh mount reads no switch from the key it starts with: nothing drops what it is given.
    s.pick(GH);
    s.to('team:a');
    expect(s.out.pick).toEqual(GH);
  });

  test('a workspace that is not known yet is no change', () => {
    const s = mount(null);
    s.pick(GH);
    s.to('team:a'); // the viewer loaded: the first key
    expect(s.out.pick).toEqual(GH);
    s.to(null); // the viewer lost for a moment
    expect(s.out.pick).toEqual(GH);
    s.to('team:a'); // and back to the same workspace
    expect(s.out.pick).toEqual(GH);
    s.to('team:b');
    expect(s.out.pick).toEqual({ filter: 'github', scope: '' });
  });

  test('personal, read before the client state has loaded, and then the team is no change', () => {
    loaded(false);
    const s = mount('user:me');
    s.pick(GH);
    s.to('team:a');
    loaded(true);
    expect(s.out.pick).toEqual(GH);
    s.to('team:b');
    expect(s.out.pick).toEqual({ filter: 'github', scope: '' });
  });

  test('another workspace after a moment with none known is still a change', () => {
    const s = mount('team:a');
    s.pick(GH);
    s.to(null);
    s.to('team:b');
    expect(s.out.pick).toEqual({ filter: 'github', scope: '' });
  });
});
