import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { applyDispatchFailure, wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { describeDispatchFailure } from '@codecast/web/lib/dispatchFailureText';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { BURST_MS, burstLine, watchDispatchFailures, type DispatchFailure } from './dispatchFailureNotice';

// Driven through the web's own applyDispatchFailure, so what stays silent is
// the rule the web's toast follows, not a copy of it.

const ID = 'a'.repeat(32);
const REFUSAL = new Error('[CONVEX M(dispatch:dispatch)] Server Error Uncaught Error: convCommand setModel conv=x: Uncaught Error: Not authorized at handler (../../convex/dispatch.ts:1:1)\n  Called by client');
const refusal = () => Object.assign(new Error(REFUSAL.message), {});
const store = () => useInboxStore.getState();

let shown: string[];
let reported: string[];
let stop: (() => void) | null;
const watch = () => {
  stop = watchDispatchFailures(useInboxStore, { show: (t) => shown.push(t), report: (a) => reported.push(a) });
  return stop;
};
const fail = (action: string, args?: unknown, error: Error = refusal()) => applyDispatchFailure(action, error, args);
const burstOver = () => jest.advanceTimersByTime(BURST_MS + 1);

beforeEach(() => {
  jest.useFakeTimers();
  shown = [];
  reported = [];
  stop = null;
  useInboxStore.setState({ sessions: {}, conversations: {}, messages: {}, pendingMessages: {}, pending: {}, lastDispatchFailure: null } as any);
  store()._setDispatch(async () => null);
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  stop?.();
  store()._clearRuntimeBindings();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('a refused write', () => {
  test('shows one line in the web\'s words', () => {
    watch();
    fail('convCommand', [ID, 'setModel']);
    expect(shown).toEqual([]);
    burstOver();
    expect(shown).toEqual(["Set model didn't go through — you don't have access to that session"]);
    expect(shown[0]).toBe(describeDispatchFailure(store().lastDispatchFailure as DispatchFailure));
  });

  test('is reported by action name only, never its args', () => {
    watch();
    fail('convCommand', [ID, 'setModel', { secret: 'typed text' }]);
    expect(reported).toEqual(['convCommand']);
  });

  test('the same failure is not shown twice when the store changes again', () => {
    watch();
    fail('convCommand', [ID, 'setModel']);
    burstOver();
    useInboxStore.setState({ dispatchErrors: 99 } as any);
    useInboxStore.setState({ currentSessionId: 'x' } as any);
    burstOver();
    expect(shown).toHaveLength(1);
    expect(reported).toHaveLength(1);
  });

  test('a failure after the first is shown on its own', () => {
    watch();
    fail('convCommand', [ID, 'setModel']);
    burstOver();
    fail('convCommand', [ID, 'resumeSession']);
    burstOver();
    expect(shown).toEqual([
      "Set model didn't go through — you don't have access to that session",
      "Resume session didn't go through — you don't have access to that session",
    ]);
  });

  test('a caller that speaks for itself can tell the line already said it', () => {
    watch();
    const error = refusal();
    fail('convCommand', [ID, 'setModel'], error);
    expect(wasDispatchFailureReported(error)).toBe(true);
  });
});

describe('a burst', () => {
  test('is one line, however many are refused at once', () => {
    watch();
    for (let i = 0; i < 6; i++) fail('convCommand', [ID, 'setModel']);
    burstOver();
    expect(shown).toEqual(["Set model didn't go through — you don't have access to that session"]);
    expect(reported).toHaveLength(6);
  });

  test('names how many other writes rode with it', () => {
    watch();
    fail('convCommand', [ID, 'setModel']);
    fail('convCommand', [ID, 'resumeSession']);
    fail('convCommand', [ID, 'resumeSession']);
    burstOver();
    expect(shown).toEqual(["Set model didn't go through — you don't have access to that session (+1 more)"]);
  });

  test('burstLine keeps one text as it is', () => {
    expect(burstLine(['a', 'a'])).toBe('a');
    expect(burstLine(['a', 'b', 'c'])).toBe('a (+2 more)');
  });
});

describe('sign-out and sign-in', () => {
  test('a failure the store held before the person signed in is never shown', () => {
    fail('convCommand', [ID, 'setModel']);
    watch();
    useInboxStore.setState({ dispatchErrors: 99 } as any);
    burstOver();
    expect(shown).toEqual([]);
    expect(reported).toEqual([]);
  });

  test('sign-out drops a line still waiting for its burst', () => {
    watch();
    fail('convCommand', [ID, 'setModel']);
    stop!();
    burstOver();
    expect(shown).toEqual([]);
  });

  test('nothing is shown after sign-out', () => {
    const off = watch();
    off();
    fail('convCommand', [ID, 'setModel']);
    burstOver();
    expect(shown).toEqual([]);
    expect(reported).toEqual([]);
  });

  test('the next account does not see the last one\'s failure', () => {
    const first = watch();
    fail('convCommand', [ID, 'setModel']);
    burstOver();
    first();
    shown = [];
    watch();
    useInboxStore.setState({ dispatchErrors: 99 } as any);
    burstOver();
    expect(shown).toEqual([]);
  });
});

describe('what the web keeps off its toast stays off the phone', () => {
  test('a quiet action', () => {
    watch();
    fail('saveQuoteDrafts');
    burstOver();
    expect(shown).toEqual([]);
  });

  test('an action whose caller reports it', () => {
    watch();
    fail('setRoomRecording');
    fail('applyLiveOps');
    burstOver();
    expect(shown).toEqual([]);
  });

  test('a read mark that is stale', () => {
    watch();
    fail('markChannelRead', ['room'], new Error('Uncaught Error: That message is not in this channel'));
    burstOver();
    expect(shown).toEqual([]);
  });

  test('a send the server already holds', () => {
    watch();
    fail('sendMessage', [ID, 'hi', undefined, 'client'], new Error('COMMAND_ID_REUSED'));
    burstOver();
    expect(shown).toEqual([]);
  });

  test('a failure that is not a permanent refusal', () => {
    watch();
    fail('convCommand', [ID, 'setModel'], new Error('network timeout'));
    burstOver();
    expect(shown).toEqual([]);
  });
});
