import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { applyDispatchFailure, wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { describeDispatchFailure } from '@codecast/web/lib/dispatchFailureText';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { BURST_MS, burstLine, callerTells, watchDispatchFailures, type DispatchFailure } from './dispatchFailureNotice';

// Driven through the web's own applyDispatchFailure, so what stays silent is
// the rule the web's toast follows, not a copy of it.

const ID = 'a'.repeat(32);
const REFUSAL = new Error('[CONVEX M(dispatch:dispatch)] Server Error Uncaught Error: convCommand setModel conv=x: Uncaught Error: Not authorized at handler (../../convex/dispatch.ts:1:1)\n  Called by client');
const refusal = () => Object.assign(new Error(REFUSAL.message), {});
const store = () => useInboxStore.getState();

let shown: string[];
let counts: (string | undefined)[];
let reported: string[];
let watching: ReturnType<typeof watchDispatchFailures> | null;
const watch = () => {
  watching = watchDispatchFailures(useInboxStore, { show: (t, more) => { shown.push(t); counts.push(more); }, report: (a, c) => reported.push(c ? `${a} ${c}` : a) });
  return watching;
};
const fail = (action: string, args?: unknown, error: Error = refusal()) => applyDispatchFailure(action, error, args);
const burstOver = () => jest.advanceTimersByTime(BURST_MS + 1);

beforeEach(() => {
  jest.useFakeTimers();
  shown = [];
  counts = [];
  reported = [];
  watching = null;
  useInboxStore.setState({ sessions: {}, conversations: {}, messages: {}, pendingMessages: {}, pending: {}, lastDispatchFailure: null } as any);
  store()._setDispatch(async () => null);
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  watching?.stop();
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

  test('is reported by its action and command, never its args', () => {
    watch();
    fail('convCommand', [ID, 'setModel', { secret: 'typed text' }]);
    fail('renameSession', [ID, 'typed']);
    // Only a name out of the code is a command.
    fail('convCommand', [ID, 'typed by a person']);
    expect(reported).toEqual(['convCommand setModel', 'renameSession', 'convCommand']);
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

describe('a caller that must speak itself', () => {
  test('takes its failure off the line, which is still reported', () => {
    watch();
    const mine = refusal();
    fail('createSession', [{ session_id: ID }], mine);
    callerTells(mine);
    burstOver();
    expect(shown).toEqual([]);
    expect(reported).toEqual(['createSession']);
  });

  test('takes only its own: another of the same burst is said, and so is the next one', () => {
    watch();
    const mine = refusal();
    fail('createSession', [{ session_id: ID }], mine);
    fail('convCommand', [ID, 'setModel']);
    callerTells(mine);
    burstOver();
    expect(shown).toEqual(["Set model didn't go through — you don't have access to that session"]);
    fail('createSession', [{ session_id: ID }]);
    burstOver();
    expect(shown).toHaveLength(2);
  });

  test('changes nothing with an error the line never heard of', () => {
    watch();
    callerTells(new Error('offline'));
    callerTells('text');
    fail('convCommand', [ID, 'setModel']);
    burstOver();
    expect(shown).toHaveLength(1);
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
    expect(shown).toEqual(["Set model didn't go through — you don't have access to that session"]);
    expect(counts).toEqual(['+1 more']);
  });

  test('burstLine keeps one text as it is', () => {
    expect(burstLine(['a', 'a'])).toEqual(['a']);
    expect(burstLine(['a', 'b', 'c'])).toEqual(['a', '+2 more']);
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
    watching!.stop();
    burstOver();
    expect(shown).toEqual([]);
  });

  test('drop forgets the waiting line and keeps watching', () => {
    watch();
    fail('convCommand', [ID, 'setModel']);
    watching!.drop();
    burstOver();
    expect(shown).toEqual([]);
    fail('convCommand', [ID, 'resumeSession']);
    burstOver();
    // Its own words alone: the dropped one is not counted into it either.
    expect(shown).toEqual([describeDispatchFailure(store().lastDispatchFailure as DispatchFailure)]);
  });

  test('nothing is shown after sign-out', () => {
    watch().stop();
    fail('convCommand', [ID, 'setModel']);
    burstOver();
    expect(shown).toEqual([]);
    expect(reported).toEqual([]);
  });

  test('the next account does not see the last one\'s failure', () => {
    const first = watch();
    fail('convCommand', [ID, 'setModel']);
    burstOver();
    first.stop();
    shown = [];
  counts = [];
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
