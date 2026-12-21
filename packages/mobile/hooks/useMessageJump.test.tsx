// The phone's one jump to a message, driven against the REAL conversation hook
// (the screen's list, highlight and opacity are not in play: what a jump owes
// the screen is a pending scroll, a window that holds the target, or the dim
// taken off). Proves the reviewer's case: a chip for an assistant message the
// store has no timestamp for, tapped, then jump-to-end, then tapped again,
// still loads its window and never leaves the list dimmed.
import { afterAll, afterEach, beforeAll, describe, expect, jest, mock, test } from 'bun:test';
import React from 'react';

const CONV = 'k57abcdefghijklmnopqrstuvwxyz012';
const TARGET = 'jd7targetmessage0000000000000001';
const TARGET_TS = 500;
const msg = (id: string, timestamp: number) => ({ _id: id, role: 'assistant', content: id, timestamp });

const convexReal = await import('convex/react');
mock.module('convex/react', () => ({ ...convexReal, useConvex: () => ({ query: async () => ({ page: [], isDone: true, continueCursor: null, messages: [], has_more: false }) }) }));
const { getFunctionName } = await import('convex/server');
const aroundArgs: unknown[] = [];
// The server's answer for the target's timestamp: a number, or null for a message that is gone.
let serverTimestamp: { timestamp: number } | null = { timestamp: TARGET_TS };
mock.module('@codecast/web/hooks/useQueryNoThrow', () => ({
  useQueryNoThrow: (fn: never, args: unknown) => {
    const name = getFunctionName(fn);
    if (name === 'conversations:getMessagesAroundTimestamp') {
      if (args !== 'skip') aroundArgs.push(args);
      // A window in flight is in flight for the route's own query too.
      return { data: args === 'skip' || holdWindows ? undefined : { messages: [msg('before', TARGET_TS - 50), msg(TARGET, TARGET_TS), msg('after', TARGET_TS + 50)], has_more_above: true, has_more_below: true } };
    }
    if (name === 'messages:getMessageTimestamp' && args !== 'skip') return { data: serverTimestamp };
    return { data: undefined };
  },
}));
mock.module('@codecast/web/hooks/useConvexSync', () => ({ useConvexSync: () => {} }));
const windowFetches: number[] = [];
// Window fetches the test answers by hand (when `holdWindows` is on): the window is in flight.
let holdWindows = false;
let heldWindows: Array<(rows: unknown) => void> = [];
const realInboxWarm = { ...(await import('@codecast/web/hooks/inboxWarm')) };
mock.module('@codecast/web/hooks/inboxWarm', () => ({
  ...realInboxWarm,
  WARM_DEEP_ROWS: 50,
  deepenConversation: async () => {},
  fetchOlderPage: async () => {},
  fetchOlderMessages: async () => ({ messages: [] }),
  // The one-shot window jumpToTimestamp asks for, answered at once with a window around the timestamp.
  fetchMessagesAround: async (_c: unknown, _id: string, ts: number) => {
    windowFetches.push(ts);
    const window = { messages: [msg('before', ts - 50), msg(TARGET, ts), msg('after', ts + 50)], has_more_above: true, has_more_below: true };
    if (!holdWindows) return window;
    return new Promise((resolve) => { heldWindows.push(() => resolve(window)); });
  },
}));

let TestRenderer: typeof import('react-test-renderer');
let useConversationMessages: typeof import('@codecast/web/hooks/useConversationMessages').useConversationMessages;
let useMessageJump: typeof import('./useMessageJump').useMessageJump;
let JUMP_SAFETY_TIMEOUT_MS: number;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useConversationMessages } = await import('@codecast/web/hooks/useConversationMessages'));
  ({ useMessageJump, JUMP_SAFETY_TIMEOUT_MS } = await import('./useMessageJump'));
  const { useInboxStore } = await import('@codecast/web/store/inboxStore');
  useInboxStore.setState((s: Record<string, unknown>) => ({ sessions: { ...(s.sessions as object), [CONV]: { _id: CONV, status: 'active', message_count: 10, agent_type: 'claude' } } }) as never);
});
afterAll(() => { mock.restore(); });

// What the screen holds, reduced to what a jump touches.
type Probe = {
  jump: (id: string) => void;
  jumpToEnd: () => void;
  cancel: () => void;
  rows: string[];
  pending: string | null;
  param: string | undefined;
  dimmed: boolean;
  scrolled: string[];
};
let probe: Probe;
let lookups: string[] = [];
// Lookups the test answers by hand (when `manual` is on), the way the server does: later.
type Held = { id: string; resolve: (ts: number | null) => void; reject: (e: Error) => void };
let manual = false;
let held: Held[] = [];
let setParamCalls: string[] = [];
let unreachableCalls = 0;
let clearParamCalls = 0;
let abandonCalls = 0;
let jumpedTo: number[] = [];

function Screen({ initialParam, known, conv = CONV, paramless = false }: { initialParam?: string; known?: Record<string, number>; conv?: string; paramless?: boolean }) {
  const [param, setParam] = React.useState<string | undefined>(initialParam);
  const [pending, setPending] = React.useState<string | null>(initialParam ?? null);
  const [dimmed, setDimmed] = React.useState(!!initialParam);
  const hook = useConversationMessages(CONV, param);
  const rows = hook.conversation?.messages ?? [];
  const messagesRef = React.useRef(rows);
  messagesRef.current = rows;
  const scrolled = React.useRef<string[]>([]);
  const { jumpToMessage: jump, cancel } = useMessageJump({
    conversationId: conv,
    paramMessageId: param,
    pendingScrollId: pending,
    messagesRef,
    knownTimestamp: (id) => known?.[id],
    lookupTimestamp: (id) => {
      lookups.push(id);
      if (!manual) return Promise.resolve(serverTimestamp ? serverTimestamp.timestamp : null);
      return new Promise<number | null>((resolve, reject) => { held.push({ id, resolve, reject }); });
    },
    scrollToLoaded: (id) => { scrolled.current.push(id); return true; },
    flash: () => {},
    jumpToTimestamp: (ts) => { jumpedTo.push(ts); hook.jumpToTimestamp(ts); },
    // `paramless` keeps the route out of it, so only the window the hook loads can show a row.
    setParams: (id) => { setParamCalls.push(id); if (!paramless) setParam(id); },
    clearParam: () => { clearParamCalls++; setParam(undefined); },
    abandonWindow: () => { abandonCalls++; hook.abandonJump(); },
    setPendingScrollId: setPending,
    onUnreachable: () => { unreachableCalls++; setDimmed(false); },
  });
  // The screen dims while a scroll is owed and lights up once it lands: the
  // pending effect's settle, reduced to its two outcomes.
  React.useEffect(() => {
    if (pending) setDimmed(true);
  }, [pending]);
  React.useEffect(() => {
    if (pending && rows.some((m: { _id: string }) => m._id === pending)) {
      scrolled.current.push(pending);
      setPending(null);
      setDimmed(false);
    }
  }, [pending, rows]);
  probe = { jump, cancel, jumpToEnd: hook.jumpToEnd, rows: rows.map((m: { _id: string }) => m._id), pending, param, dimmed, scrolled: scrolled.current };
  return null;
}

const settle = () => TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function mount(initialParam?: string, known?: Record<string, number>, paramless = false) {
  windowFetches.length = 0;
  aroundArgs.length = 0;
  lookups = [];
  held = [];
  setParamCalls = [];
  unreachableCalls = 0;
  clearParamCalls = 0;
  abandonCalls = 0;
  heldWindows = [];
  jumpedTo = [];
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Screen initialParam={initialParam} known={known} paramless={paramless} />); });
  await settle();
  await settle();
  return r;
}

describe('a jump to a message outside the loaded window', () => {
  test('tap, jump to end, tap the same message again: the window loads and the dim clears', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    const r = await mount();
    // 1. The chip: the store has no timestamp, so it is looked up and the window loads.
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    expect(lookups).toEqual([TARGET]);
    expect(windowFetches).toEqual([TARGET_TS]);
    expect(probe.rows).toContain(TARGET);
    expect(probe.scrolled).toEqual([TARGET]);
    expect(probe.dimmed).toBe(false);
    // 2. Jump to end: the target is dismissed and the window goes.
    await TestRenderer.act(async () => { probe.jumpToEnd(); });
    await settle();
    expect(probe.rows).not.toContain(TARGET);
    // 3. The same chip again: it must load the window again, not only set the param (same id, nothing changes).
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    expect(windowFetches).toEqual([TARGET_TS, TARGET_TS]);
    expect(probe.rows).toContain(TARGET);
    expect(probe.scrolled).toEqual([TARGET, TARGET]);
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a message the server no longer has takes the dim off and loads nothing', async () => {
    serverTimestamp = null;
    const r = await mount();
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    expect(windowFetches).toEqual([]);
    expect(probe.param).toBeUndefined();
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a message the store holds a timestamp for skips the lookup', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    const r = await mount(undefined, { [TARGET]: TARGET_TS });
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    expect(lookups).toEqual([]);
    expect(windowFetches).toEqual([TARGET_TS]);
    expect(probe.rows).toContain(TARGET);
    expect(probe.dimmed).toBe(false);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('only the newest jump acts: a slow lookup for an earlier tap is dropped', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    const r = await mount();
    await TestRenderer.act(async () => { probe.jump('first'); probe.jump(TARGET); });
    await settle();
    expect(windowFetches).toEqual([TARGET_TS]);
    expect(probe.param).toBe(TARGET);
    await TestRenderer.act(async () => { r.unmount(); });
  });
});

describe('a ?message= deep link', () => {
  test('to a message that is gone does not leave the list dimmed', async () => {
    serverTimestamp = null;
    const r = await mount(TARGET);
    expect(lookups).toEqual([TARGET]);
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('to a message that exists is not looked up twice and still scrolls', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    const r = await mount(TARGET);
    expect(lookups).toEqual([TARGET]);
    expect(probe.pending).toBeNull();
    expect(probe.scrolled).toContain(TARGET);
    await TestRenderer.act(async () => { r.unmount(); });
  });
});

const flush = () => TestRenderer.act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
afterEach(() => { jest.useRealTimers(); manual = false; holdWindows = false; });

// The lookup is answered by hand, so the jump is in flight when the next thing happens.
describe('a lookup still in flight when something else happens', () => {
  const answer = (i: number, ts: number | null) => TestRenderer.act(async () => { held[i].resolve(ts); await Promise.resolve(); });
  // A window with TARGET, 'before' and 'after' loaded, then every lookup is held.
  async function mountLoaded() {
    const r = await mount(undefined, { [TARGET]: TARGET_TS });
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    expect(probe.rows).toContain('before');
    manual = true;
    held = [];
    jumpedTo = [];
    setParamCalls = [];
    return r;
  }

  test('A: a jump to a loaded message takes the dim off, and the earlier answer is ignored', async () => {
    const r = await mountLoaded();
    await TestRenderer.act(async () => { probe.jump('X'); });
    expect(probe.pending).toBe('X');
    expect(probe.dimmed).toBe(true);
    await TestRenderer.act(async () => { probe.jump('before'); });
    expect(probe.scrolled).toContain('before');
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    await answer(0, 700);
    await settle();
    expect(jumpedTo).toEqual([]);
    expect(setParamCalls).toEqual([]);
    expect(probe.pending).toBeNull();
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('B: jump to end cancels the lookup, and its late answer does not drag the reader back', async () => {
    const r = await mountLoaded();
    await TestRenderer.act(async () => { probe.jump('X'); });
    expect(probe.dimmed).toBe(true);
    // handleJumpToEnd / handleJumpToStart: cancel(), then the hook's own jump.
    await TestRenderer.act(async () => { probe.cancel(); probe.jumpToEnd(); });
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    await answer(0, 700);
    await settle();
    expect(jumpedTo).toEqual([]);
    expect(setParamCalls).toEqual([]);
    expect(probe.dimmed).toBe(false);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('B: a failed lookup after a cancel does not touch the screen either', async () => {
    const r = await mountLoaded();
    await TestRenderer.act(async () => { probe.jump('X'); });
    await TestRenderer.act(async () => { probe.cancel(); });
    const before = unreachableCalls;
    await TestRenderer.act(async () => { held[0].reject(new Error('offline')); await Promise.resolve(); });
    await settle();
    expect(unreachableCalls).toBe(before);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('B: a session change drops the answer and takes the dim off', async () => {
    const r = await mountLoaded();
    await TestRenderer.act(async () => { probe.jump('X'); });
    expect(probe.dimmed).toBe(true);
    // The org route reuses the screen for another session.
    await TestRenderer.act(async () => { r.update(<Screen known={{ [TARGET]: TARGET_TS }} conv="k57otherconversation0000000000002" />); });
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    await answer(0, 700);
    await settle();
    expect(jumpedTo).toEqual([]);
    expect(setParamCalls).toEqual([]);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('B: an unmount drops the answer: no jump, no setParams on whatever route is focused', async () => {
    const r = await mountLoaded();
    await TestRenderer.act(async () => { probe.jump('X'); });
    await TestRenderer.act(async () => { r.unmount(); });
    await answer(0, 700);
    await settle();
    expect(jumpedTo).toEqual([]);
    expect(setParamCalls).toEqual([]);
  });

  test('a ?message= deep link whose lookup is cancelled is not unreachable-ed late', async () => {
    manual = true;
    const r = await mount(TARGET);
    expect(held.length).toBe(1);
    await TestRenderer.act(async () => { probe.cancel(); });
    const before = unreachableCalls;
    await answer(0, null);
    await settle();
    expect(unreachableCalls).toBe(before);
    await TestRenderer.act(async () => { r.unmount(); });
  });
});

describe('the safety timeout', () => {
  test('a jump that never lands takes the dim off after the timeout, and not before', async () => {
    const r = await mountLoaded2();
    jest.useFakeTimers();
    await TestRenderer.act(async () => { probe.jump('X'); });
    expect(probe.dimmed).toBe(true);
    await TestRenderer.act(async () => { jest.advanceTimersByTime(JUMP_SAFETY_TIMEOUT_MS - 1); });
    expect(probe.dimmed).toBe(true);
    expect(probe.pending).toBe('X');
    await TestRenderer.act(async () => { jest.advanceTimersByTime(1); });
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    // The answer that finally comes is dropped.
    await TestRenderer.act(async () => { held[0].resolve(700); await Promise.resolve(); });
    expect(jumpedTo).toEqual([]);
    expect(setParamCalls).toEqual([]);
    jest.useRealTimers();
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a jump that landed in time is left alone', async () => {
    const r = await mount(undefined, { [TARGET]: TARGET_TS });
    jest.useFakeTimers();
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await TestRenderer.act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(probe.rows).toContain(TARGET);
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    const before = unreachableCalls;
    await TestRenderer.act(async () => { jest.advanceTimersByTime(JUMP_SAFETY_TIMEOUT_MS * 2); });
    expect(unreachableCalls).toBe(before);
    jest.useRealTimers();
    await TestRenderer.act(async () => { r.unmount(); });
  });

  async function mountLoaded2() {
    const r = await mount();
    manual = true;
    return r;
  }
});

// The jump has started its window (jumpToTimestamp) and the reader moves on
// before it lands: the window must not arrive later, and the route must not
// keep pointing at the message they left.
describe('a far jump whose window is still loading when the reader moves on', () => {
  const landWindow = () => TestRenderer.act(async () => { heldWindows.forEach((land) => land(null)); await Promise.resolve(); });
  const startJump = async (paramless: boolean) => {
    serverTimestamp = { timestamp: TARGET_TS };
    holdWindows = true;
    const r = await mount(undefined, { [TARGET]: TARGET_TS }, paramless);
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    // In flight: the window was asked for and has not answered; the route names the message.
    expect(windowFetches).toEqual([TARGET_TS]);
    expect(probe.rows).not.toContain(TARGET);
    expect(probe.dimmed).toBe(true);
    return r;
  };

  test('cancel drops the window that arrives late', async () => {
    const r = await startJump(true);
    await TestRenderer.act(async () => { probe.cancel(); });
    expect(abandonCalls).toBe(1);
    await landWindow();
    await settle();
    expect(probe.rows).not.toContain(TARGET);
    expect(probe.dimmed).toBe(false);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('cancel takes ?message= out of the route, so the target does not re-arm', async () => {
    const r = await startJump(false);
    expect(probe.param).toBe(TARGET);
    await TestRenderer.act(async () => { probe.cancel(); });
    expect(clearParamCalls).toBe(1);
    expect(probe.param).toBeUndefined();
    await landWindow();
    await settle();
    expect(probe.rows).not.toContain(TARGET);
    expect(probe.pending).toBeNull();
    expect(probe.dimmed).toBe(false);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a jump to a loaded message abandons the earlier far jump the same way', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    const r = await mount(undefined, { [TARGET]: TARGET_TS, X: 700 }, true);
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    expect(probe.rows).toContain('before');
    // A far jump to X, its window in flight, then a tap on a message the window holds.
    holdWindows = true;
    await TestRenderer.act(async () => { probe.jump('X'); });
    expect(probe.dimmed).toBe(true);
    await TestRenderer.act(async () => { probe.jump('before'); });
    expect(abandonCalls).toBe(1);
    expect(probe.dimmed).toBe(false);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('the safety timeout drops the window and the param as well as the dim', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    holdWindows = true;
    const r = await mount(undefined, { [TARGET]: TARGET_TS });
    jest.useFakeTimers();
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await TestRenderer.act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(windowFetches).toEqual([TARGET_TS]);
    expect(probe.param).toBe(TARGET);
    expect(probe.dimmed).toBe(true);
    await TestRenderer.act(async () => { jest.advanceTimersByTime(JUMP_SAFETY_TIMEOUT_MS); });
    expect(abandonCalls).toBe(1);
    expect(clearParamCalls).toBe(1);
    expect(probe.param).toBeUndefined();
    expect(probe.dimmed).toBe(false);
    jest.useRealTimers();
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a jump that has landed is not abandoned by a later cancel: the param and window stay', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    const r = await mount(undefined, { [TARGET]: TARGET_TS });
    await TestRenderer.act(async () => { probe.jump(TARGET); });
    await settle();
    expect(probe.rows).toContain(TARGET);
    await TestRenderer.act(async () => { probe.cancel(); });
    expect(abandonCalls).toBe(0);
    expect(clearParamCalls).toBe(0);
    expect(probe.rows).toContain(TARGET);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a cancel while the lookup is still out touches neither the hook nor the route', async () => {
    serverTimestamp = { timestamp: TARGET_TS };
    manual = true;
    const r = await mount();
    await TestRenderer.act(async () => { probe.jump('X'); });
    await TestRenderer.act(async () => { probe.cancel(); });
    expect(abandonCalls).toBe(0);
    expect(clearParamCalls).toBe(0);
    await TestRenderer.act(async () => { r.unmount(); });
  });

  test('a session change leaves the next session\'s hook and route alone', async () => {
    const r = await startJump(false);
    await TestRenderer.act(async () => { r.update(<Screen known={{ [TARGET]: TARGET_TS }} conv="k57otherconversation0000000000002" />); });
    expect(abandonCalls).toBe(0);
    expect(clearParamCalls).toBe(0);
    await TestRenderer.act(async () => { r.unmount(); });
  });
});
