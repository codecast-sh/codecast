// A refused create opens a dialog that holds its Retry, so the root failure line must leave it out. Through the
// real store and its real failure handler: the promise the caller holds rejects with the very error the line was told of.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';

const alerts: string[] = [];
const bodies: string[] = [];
const buttons: { text: string; onPress?: () => void }[][] = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string, body?: string, b?: { text: string; onPress?: () => void }[]) => { alerts.push(title); bodies.push(body ?? ''); buttons.push(b ?? []); } }));

const { applyDispatchFailure } = await import('@codecast/web/lib/dispatchBinding');
const { useInboxStore } = await import('@codecast/web/store/inboxStore');
const { BURST_MS, callerTells, watchDispatchFailures } = await import('@/lib/dispatchFailureNotice');
const { watchSessionCreate } = await import('./watchSessionCreate');

const store = () => useInboxStore.getState();
const press = (dialog: number, text: string) => buttons[dialog].find((b) => b.text === text)!.onPress!();
const shown: string[] = [];
const reported: string[] = [];
const sent: string[] = [];
let watching: ReturnType<typeof watchDispatchFailures>;
const lineOver = () => new Promise((resolve) => setTimeout(resolve, BURST_MS + 100));

beforeEach(() => {
  alerts.length = bodies.length = buttons.length = shown.length = reported.length = sent.length = 0;
  useInboxStore.setState({ sessions: {}, conversations: {}, buckets: {}, bucketAssignments: {}, pending: {}, lastDispatchFailure: null } as any);
  store()._setDispatchError(applyDispatchFailure);
  store()._setDispatch(async (action: string) => {
    sent.push(action);
    throw new Error(`[CONVEX M(dispatch:dispatch)] Server Error Uncaught Error: ${action}: Not authorized at handler (../../convex/dispatch.ts:1:1)`);
  });
  watching = watchDispatchFailures(useInboxStore, { show: (t) => shown.push(t), report: (a) => reported.push(a) });
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  watching.stop();
  store()._setDispatchError(() => {});
  store()._clearRuntimeBindings();
  mock.restore();
});

test('a session the server refuses opens its dialog and no line', async () => {
  const create = (stubId: string) => store().createSession({ agent_type: 'claude_code', session_id: stubId });
  const started = store().beginOptimisticSession({ agentType: 'claude_code', deferCreate: true, create });
  watchSessionCreate(started.stubId, started.materialize(), create);
  await lineOver();
  expect(sent).toContain('createSession');
  expect(alerts).toEqual(["Session didn't start"]);
  expect(shown).toEqual([]);
  expect(reported).toEqual(['createSession']);
});

test('a label the server refuses hands its caller the error the line was told of', async () => {
  const refused = await store().createBucket({ name: 'Later' }).then(() => null, (error: unknown) => error);
  callerTells(refused);
  await lineOver();
  expect(sent).toContain('createBucket');
  expect(shown).toEqual([]);
  expect(reported).toEqual(['createBucket']);
});

test('without the caller taking it, the line says it', async () => {
  await store().createBucket({ name: 'Later' }).catch(() => {});
  await lineOver();
  expect(shown).toHaveLength(1);
});

const REFUSAL_HEAD = '[CONVEX M(dispatch:dispatch)] [Request ID: 0a1b2c3d4e5f] Server Error Uncaught Error:';
const refusedWith = (reason: string) => new Error(`${REFUSAL_HEAD} ${reason} at handler (../../convex/dispatch.ts:1:1)\n  Called by client`);
const noMemoryReason = async () => {
  const { noMemoryRefusal } = await import('@codecast/convex/convex/sessionLaunch');
  return noMemoryRefusal({ device_id: 'd1', display_name: 'Studio', settings: {} }, true)!;
};

// The dialog speaks the server's words only for a message that carries the marker of a thrown refusal. Every other shape keeps the old
// sentence, which is the only text that says "Retrying is safe". Real message shapes, a request id included.
const DIDNT = "The server didn't confirm the new session. Retrying is safe.";
test("the dialog carries the server's own words only when the server spoke them", async () => {
  const { refusedCreateBody } = await import('./watchSessionCreate');
  const reason = await noMemoryReason();
  const body = refusedCreateBody(refusedWith(reason));
  expect(body).toBe(reason);
  expect(body).toContain('Studio cannot start a session without memory yet.');
  expect(body).not.toContain('Retrying is safe');
  expect(body).not.toContain('Request ID');
  expect(body).not.toContain('..');
  // A sentence of the server's with no full stop gets one; a lowercase start is capitalized.
  expect(refusedCreateBody(refusedWith('the session limit was reached'))).toBe('The session limit was reached.');
  expect(refusedCreateBody(new Error(`${REFUSAL_HEAD} Pick a folder first`))).toBe('Pick a folder first.');
});

test('every message without that marker, and the ones that are not sentences for a person, keep the old sentence', async () => {
  const { refusedCreateBody } = await import('./watchSessionCreate');
  const shapes: unknown[] = [
    new Error(''),
    undefined,
    'network error',
    // a validation error: no marker
    new Error('[CONVEX M(dispatch:dispatch)] [Request ID: 0a1b2c3d4e5f] Server Error\nArgumentValidationError: Object contains extra field `no_memory` that is not in the validator.'),
    // a missing function: no marker
    new Error("[CONVEX M(dispatch:dispatch)] [Request ID: 0a1b2c3d4e5f] Server Error Could not find public function for 'dispatch:dispatch'. Did you forget to run `npx convex dev`?"),
    // a request id alone
    new Error('[Request ID: 0a1b2c3d4e5f] Server Error'),
    // a dropped dispatch
    new Error('dispatch dropped: the connection closed before the server answered'),
    // marked, but not a sentence for a person
    refusedWith('createSession: Not authorized'),
    refusedWith('Too many reads in a single function execution (limit: 4096)'),
    new Error(`${REFUSAL_HEAD} Convex limit exceeded`),
  ];
  for (const shape of shapes) expect(refusedCreateBody(shape)).toBe(DIDNT);
});

test('a refused start for a machine without support says so in the dialog, through the real store and watcher', async () => {
  const reason = await noMemoryReason();
  store()._setDispatch(async () => { throw refusedWith(reason); });
  const create = (stubId: string) => store().createSession({ agent_type: 'claude_code', session_id: stubId, no_memory: true });
  const started = store().beginOptimisticSession({ agentType: 'claude_code', deferCreate: true, create });
  watchSessionCreate(started.stubId, started.materialize(), create);
  await lineOver();
  expect(alerts).toEqual(["Session didn't start"]);
  expect(bodies[0]).toBe(reason);
  expect(shown).toEqual([]);
});

// The no-memory refusal is not a dead end: the dialog offers a third button, and only that refusal does. The press is the person's.
// Through the real store: the first create is refused; the press drops the stub's mark and the re-send goes out without the flag, with the
// typed message still on the stub. The create the sheet builds reads no store (launchSwitchArgs), as here.
const sheetCreate = (creates: Record<string, unknown>[], reasonFor: (n: number) => Error | null) => {
  const dispatch = async (action: string, args: Record<string, unknown>[]) => {
    if (action !== 'createSession') return undefined;
    creates.push(args[0]);
    const refusal = reasonFor(creates.length);
    if (refusal) throw refusal;
    return args[0].session_id;
  };
  store()._setDispatch(dispatch as never);
  return async (launchSwitchArgs: (l: { temporary: boolean; noMemory: boolean }, share: boolean, withMemory?: boolean) => object) =>
    (stubId: string, withMemory = false) => store().createSession({ agent_type: 'claude_code', session_id: stubId, ...launchSwitchArgs({ temporary: false, noMemory: true }, false, withMemory) });
};

test('Start with memory re-sends the create without the flag, drops the mark and keeps the typed message', async () => {
  const { launchSwitchArgs } = await import('./launchSwitches');
  const reason = await noMemoryReason();
  const creates: Record<string, unknown>[] = [];
  const create = (await sheetCreate(creates, (n) => (n === 1 ? refusedWith(reason) : null))(launchSwitchArgs));
  const started = store().beginOptimisticSession({ agentType: 'claude_code', deferCreate: true, create });
  const stubId = started.stubId;
  store().setStubNoMemory(stubId, true);
  const clientId = store().addOptimisticMessage(stubId, 'first words typed before the start');
  store().sendMessageWhenReady(stubId, 'first words typed before the start', undefined, clientId);
  const typed = () => ((store().pendingMessages as any)[stubId] ?? []).filter((m: any) => m.content === 'first words typed before the start');
  watchSessionCreate(stubId, started.materialize(), create);
  await lineOver();
  expect(creates).toHaveLength(1);
  expect(creates[0].no_memory).toBe(true);
  expect(buttons[0].map((b) => b.text)).toEqual(['Not now', 'Start with memory', 'Retry']);
  // Nothing re-sends on its own.
  expect(creates).toHaveLength(1);
  expect((store().sessions[stubId] as any).no_memory).toBe(true);
  expect(typed()).toHaveLength(1);

  press(0, 'Start with memory');
  await lineOver();
  expect(creates).toHaveLength(2);
  expect(creates[1].session_id).toBe(stubId);
  expect('no_memory' in creates[1]).toBe(false);
  expect((store().sessions[stubId] as any)?.no_memory).toBeUndefined();
  expect((store().conversations[stubId] as any)?.no_memory).toBeUndefined();
  expect(typed()).toHaveLength(1);
  expect(typed()[0]._isFailed).toBeFalsy();
});

// The flag fails toward no memory: a Retry re-sends what the person launched with whatever the stub row is by then, and only the press
// takes it off, for that re-send and for every later Retry of it.
test('a Retry still asks for no memory with the stub row gone, and after Start with memory both the re-send and a second Retry go without', async () => {
  const { launchSwitchArgs } = await import('./launchSwitches');
  const reason = await noMemoryReason();
  const creates: Record<string, unknown>[] = [];
  const create = await sheetCreate(creates, (n) => (n <= 2 ? refusedWith(reason) : n === 3 ? refusedWith('Pick a folder first') : null))(launchSwitchArgs);
  const started = store().beginOptimisticSession({ agentType: 'claude_code', deferCreate: true, create });
  const stubId = started.stubId;
  store().setStubNoMemory(stubId, true);
  watchSessionCreate(stubId, started.materialize(), create);
  await lineOver();
  // The stub's rows are gone (a rekey, a cleanup) when the person presses Retry.
  useInboxStore.setState({ sessions: {}, conversations: {} } as any);
  press(0, 'Retry');
  await lineOver();
  expect(creates.map((c) => c.no_memory)).toEqual([true, true]);
  expect(buttons[1].map((b) => b.text)).toEqual(['Not now', 'Start with memory', 'Retry']);

  press(1, 'Start with memory');
  await lineOver();
  expect(creates).toHaveLength(3);
  expect('no_memory' in creates[2]).toBe(false);
  // That re-send is refused for another reason: its dialog has no third button, and its Retry stays with memory.
  expect(buttons[2].map((b) => b.text)).toEqual(['Not now', 'Retry']);
  press(2, 'Retry');
  await lineOver();
  expect(creates).toHaveLength(4);
  expect('no_memory' in creates[3]).toBe(false);
});

test('Retry re-sends the same create with the flag, and other refusals offer no third button', async () => {
  const { launchSwitchArgs } = await import('./launchSwitches');
  const reason = await noMemoryReason();
  const creates: Record<string, unknown>[] = [];
  const create = await sheetCreate(creates, (n) => (n === 1 ? refusedWith(reason) : null))(launchSwitchArgs);
  const started = store().beginOptimisticSession({ agentType: 'claude_code', deferCreate: true, create });
  store().setStubNoMemory(started.stubId, true);
  watchSessionCreate(started.stubId, started.materialize(), create);
  await lineOver();
  press(0, 'Retry');
  await lineOver();
  expect(creates.map((c) => c.no_memory)).toEqual([true, true]);

  buttons.length = 0;
  store()._setDispatch((async () => { throw refusedWith('Pick a folder first'); }) as never);
  const other = (stubId: string) => store().createSession({ agent_type: 'claude_code', session_id: stubId });
  const second = store().beginOptimisticSession({ agentType: 'claude_code', deferCreate: true, create: other });
  watchSessionCreate(second.stubId, second.materialize(), other);
  await lineOver();
  expect(buttons[0].map((b) => b.text)).toEqual(['Not now', 'Retry']);
});

// After "Not now" the way on is the failed bubble's Try again, which makes the create from the stub: the same refusal opens the same choice.
test('Try again on the failed bubble offers Start with memory for that refusal, and only for it', async () => {
  const { retryFailedBubble } = await import('./watchSessionCreate');
  const reason = await noMemoryReason();
  const creates: Record<string, unknown>[] = [];
  let refusal: Error | null = refusedWith(reason);
  store()._setDispatch((async (action: string, args: Record<string, unknown>[]) => {
    if (action !== 'createSession') return undefined;
    creates.push(args[0]);
    if (refusal) throw refusal;
    return args[0].session_id;
  }) as never);
  const started = store().beginOptimisticSession({ agentType: 'claude_code', projectPath: '/repo', deferCreate: true, create: async (id: string) => id });
  const stubId = started.stubId;
  store().setStubNoMemory(stubId, true);
  const clientId = store().addOptimisticMessage(stubId, 'typed words');
  store().markOptimisticAsFailed(stubId, clientId);
  const answers: string[] = [];
  const again = () => { void retryFailedBubble(stubId, clientId, 'typed words', again).then((a) => answers.push(String(a))); };
  again();
  await lineOver();
  expect(creates.map((c) => c.no_memory)).toEqual([true]);
  expect(answers).toEqual(['told']); // the screen says nothing of its own
  expect(shown).toEqual([]);
  expect(bodies).toEqual([reason]);
  expect(buttons[0].map((b) => b.text)).toEqual(['Not now', 'Start with memory', 'Retry']);

  press(0, 'Retry');
  await lineOver();
  expect(creates.map((c) => c.no_memory)).toEqual([true, true]);

  // Another refusal keeps what Try again did before: no dialog, and the screen's own line.
  refusal = refusedWith('Pick a folder first');
  press(1, 'Retry');
  await lineOver();
  expect(alerts).toHaveLength(2);
  expect(answers).toEqual(['told', 'told', 'unavailable']);

  refusal = refusedWith(reason);
  again();
  await lineOver();
  refusal = null;
  press(2, 'Start with memory');
  await lineOver();
  expect(creates).toHaveLength(5);
  expect('no_memory' in creates[4]).toBe(false);
  expect(alerts).toHaveLength(3);
});
