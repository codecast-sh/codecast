// What a far jump owes the list once its window lands (hooks/useJumpLanding),
// with the timers resolved by hand. Proves the reviewer's case: the fade-in a
// landing schedules must not undo the dim of a NEW far jump started inside its
// 250 ms, and that landing's scroll must not chase a window about to be replaced.
import { afterEach, beforeAll, describe, expect, jest, test } from 'bun:test';
import React from 'react';

let TestRenderer: typeof import('react-test-renderer');
let useJumpLanding: typeof import('./useJumpLanding').useJumpLanding;
let LANDING_DELAY_MS: number;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useJumpLanding, LANDING_DELAY_MS } = await import('./useJumpLanding'));
});
afterEach(() => { jest.useRealTimers(); });

// The list's opacity as the screen drives it: dim() and undim() are the only writers.
type Screen = { setPending: (id: string | null) => void; setRows: (ids: string[]) => void; pending: string | null };
let screen: Screen;
let opacity = 1;
let events: string[] = [];

function Harness() {
  const [pending, setPending] = React.useState<string | null>(null);
  const [rows, setRows] = React.useState<Array<{ _id: string }>>([{ _id: 'old' }]);
  useJumpLanding({
    pendingScrollId: pending,
    messages: rows,
    setPendingScrollId: setPending,
    markTarget: (id) => events.push(`mark ${id}`),
    scrollToLoaded: (id) => { events.push(`scroll ${id}`); return true; },
    flash: (id) => events.push(`flash ${id}`),
    dim: () => { opacity = 0.55; events.push('dim'); },
    undim: () => { opacity = 1; events.push('undim'); },
  });
  screen = { setPending, setRows: (ids) => setRows(ids.map((_id) => ({ _id }))), pending };
  return null;
}

async function mount() {
  opacity = 1;
  events = [];
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Harness />); });
  return r;
}
const advance = (ms: number) => TestRenderer.act(async () => { jest.advanceTimersByTime(ms); });

describe('a far jump landing', () => {
  test('dims while the window loads, then scrolls, flashes and fades back in after the delay', async () => {
    jest.useFakeTimers();
    const r = await mount();
    await TestRenderer.act(async () => { screen.setPending('X'); });
    expect(opacity).toBe(0.55);
    await TestRenderer.act(async () => { screen.setRows(['a', 'X', 'b']); });
    // Found: the pending id clears and the target is marked at once; nothing scrolls yet.
    expect(screen.pending).toBeNull();
    expect(events).toEqual(['dim', 'mark X']);
    await advance(LANDING_DELAY_MS - 1);
    expect(opacity).toBe(0.55);
    await advance(1);
    expect(events).toEqual(['dim', 'mark X', 'scroll X', 'flash X', 'undim']);
    expect(opacity).toBe(1);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a new far jump that starts inside the landing delay keeps the list dimmed', async () => {
    jest.useFakeTimers();
    const r = await mount();
    await TestRenderer.act(async () => { screen.setPending('X'); });
    await TestRenderer.act(async () => { screen.setRows(['a', 'X', 'b']); });
    // 100 ms into X's landing, the reader taps a chip for a message outside the window.
    await advance(100);
    await TestRenderer.act(async () => { screen.setPending('Y'); });
    expect(opacity).toBe(0.55);
    // X's fade-in, its scroll and its flash are gone with it: Y's window has not landed.
    await advance(LANDING_DELAY_MS * 2);
    expect(opacity).toBe(0.55);
    expect(events).toEqual(['dim', 'mark X', 'dim']);
    // Y lands and fades the list back in once.
    await TestRenderer.act(async () => { screen.setRows(['c', 'Y', 'd']); });
    await advance(LANDING_DELAY_MS);
    expect(opacity).toBe(1);
    expect(events.slice(3)).toEqual(['mark Y', 'scroll Y', 'flash Y', 'undim']);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('an unmount inside the landing delay scrolls nothing', async () => {
    jest.useFakeTimers();
    const r = await mount();
    await TestRenderer.act(async () => { screen.setPending('X'); });
    await TestRenderer.act(async () => { screen.setRows(['a', 'X']); });
    await TestRenderer.act(async () => { r.unmount(); });
    await advance(LANDING_DELAY_MS * 2);
    expect(events).toEqual(['dim', 'mark X']);
  });
});
