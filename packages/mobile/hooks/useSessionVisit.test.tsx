// The screen's visit: where the person stopped reading, the row it falls on, and
// the recap's feed and ask mounted with the screen, not with the tile row.
// Run: bun test --isolate hooks/useSessionVisit.test.tsx
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const CONV = 'k97cxdv2nqef5wfm26jvrxf6fd84a30y';
let shown = true;
let visit: { until: number; surface: string; new_count: number; more: boolean } | null = null;
const calls: Array<[string | undefined, unknown, boolean]> = [];
const reads: Array<string | undefined> = [];
mock.module('@/hooks/useScreenOnShow', () => ({ useScreenOnShow: () => shown }));
mock.module('@/hooks/useReportSessionView', () => ({ sessionViewClientId: () => 'client-1' }));
mock.module('@codecast/web/hooks/useVisitKey', () => ({ useVisitKey: (v: boolean) => (v ? 1 : 0) }));
mock.module('@codecast/web/hooks/useStoppedHere', () => ({ useStoppedHere: (id: string | undefined) => { reads.push(id); return visit; } }));
mock.module('@codecast/web/hooks/useRecapSession', () => ({ useRecapSession: (id: string | undefined, v: unknown, active: boolean) => { calls.push([id, v, active]); } }));

let TestRenderer: typeof import('react-test-renderer');
let useSessionVisit: typeof import('./useSessionVisit').useSessionVisit;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useSessionVisit } = await import('./useSessionVisit'));
});
beforeEach(() => { shown = true; visit = null; calls.length = 0; reads.length = 0; });

let seen: ReturnType<typeof import('./useSessionVisit').useSessionVisit>;
function Probe({ id, messages }: { id: string | undefined; messages: Array<{ timestamp: number }> }) {
  seen = useSessionVisit(id, messages, false);
  return null;
}
const run = (id: string | undefined, messages: Array<{ timestamp: number }> = []) => TestRenderer.act(() => { TestRenderer.create(<Probe id={id} messages={messages} />); });

describe('useSessionVisit', () => {
  test('mounts the recap with the screen, passing the visit and whether the screen is shown', () => {
    visit = { until: 150, surface: 'web', new_count: 2, more: false };
    run(CONV, [{ timestamp: 100 }, { timestamp: 200 }, { timestamp: 300 }]);
    expect(calls[0]).toEqual([CONV, visit, true]);
    expect(seen.stoppedHere).toBe(visit);
    expect(seen.stoppedHereAt).toBe(1);
  });

  test('a screen that is not shown passes that on, so a hidden screen asks nothing', () => {
    shown = false;
    run(CONV);
    expect(calls[0][2]).toBe(false);
  });

  test('a session that is not a real conversation yet reads and asks for nothing', () => {
    run('temp-session-1');
    expect(reads).toEqual([undefined]);
    expect(calls[0][0]).toBeUndefined();
    expect(seen).toEqual({ stoppedHere: null, stoppedHereAt: -1 });
  });
});
