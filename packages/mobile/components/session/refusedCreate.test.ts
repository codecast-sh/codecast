// A refused create opens a dialog that holds its Retry, so the root failure line must leave it out. Through the
// real store and its real failure handler: the promise the caller holds rejects with the very error the line was told of.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';

const alerts: string[] = [];
const bodies: string[] = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string, body?: string) => { alerts.push(title); bodies.push(body ?? ''); } }));

const { applyDispatchFailure } = await import('@codecast/web/lib/dispatchBinding');
const { useInboxStore } = await import('@codecast/web/store/inboxStore');
const { BURST_MS, callerTells, watchDispatchFailures } = await import('@/lib/dispatchFailureNotice');
const { watchSessionCreate } = await import('./watchSessionCreate');

const store = () => useInboxStore.getState();
const shown: string[] = [];
const reported: string[] = [];
const sent: string[] = [];
let watching: ReturnType<typeof watchDispatchFailures>;
const lineOver = () => new Promise((resolve) => setTimeout(resolve, BURST_MS + 100));

beforeEach(() => {
  alerts.length = bodies.length = shown.length = reported.length = sent.length = 0;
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

// A start refused for a machine that cannot start a session without memory: the dialog names the machine, through the real store, the
// real failure handler and the real watcher.
test('a refused start for a machine without support says so in the dialog', async () => {
  const { noMemoryRefusal } = await import('@codecast/convex/convex/sessionLaunch');
  const reason = noMemoryRefusal({ device_id: 'd1', display_name: 'Studio', settings: {} }, true)!;
  store()._setDispatch(async () => { throw new Error(`[CONVEX M(dispatch:dispatch)] Server Error Uncaught Error: ${reason} at handler (../../convex/dispatch.ts:1:1)`); });
  const create = (stubId: string) => store().createSession({ agent_type: 'claude_code', session_id: stubId, no_memory: true });
  const started = store().beginOptimisticSession({ agentType: 'claude_code', deferCreate: true, create });
  watchSessionCreate(started.stubId, started.materialize(), create);
  await lineOver();
  expect(alerts).toEqual(["Session didn't start"]);
  expect(bodies[0]).toContain('Studio cannot start a session without memory yet');
  expect(bodies[0]).toContain('Retrying is safe.');
  expect(shown).toEqual([]);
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

// A start the server refuses for a machine that cannot start a session without memory says so in the dialog, by the machine's name,
// and the dialog still holds the Retry (docs/architecture/no-memory.md NM6).
test("the dialog carries the server's own reason when it gave one, and the old words when it did not", async () => {
  const { refusedCreateBody } = await import('./watchSessionCreate');
  const { noMemoryRefusal } = await import('@codecast/convex/convex/sessionLaunch');
  const reason = noMemoryRefusal({ device_id: 'd1', display_name: 'Studio', settings: {} }, true)!;
  const body = refusedCreateBody(new Error(`[CONVEX M(dispatch:dispatch)] Server Error Uncaught Error: ${reason} at handler (../../convex/dispatch.ts:1:1)`));
  expect(body).toContain('Studio cannot start a session without memory yet');
  expect(body.endsWith('Retrying is safe.')).toBe(true);
  expect(body).not.toContain('..');
  expect(refusedCreateBody(new Error(''))).toBe("The server didn't confirm the new session. Retrying is safe.");
});
