// The banner a conversation shows while it moves between machines
// (DeviceMoveStatusStrip), mounted over the real store: the step it is on, the
// clock on the wait for its turn, Move now (after its review) and Cancel, which
// must show their effect on the press, before the server or the runner answers,
// and a move that landed where nothing has started the session yet.
//
// Run: bun test components/__tests__/deviceMoveStrip.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { landedStage, RESUME_STILL_QUEUED, WAITING_FOR_TURN } from "@codecast/shared/contracts/moveRehearsal";
import { MIGRATION_FAILED_LINGER_MS, type MigrationBatch } from "../../lib/migrationPlan";

const owner = {};
/** What the batch feed was last asked for: "skip" when nothing listens. */
let feed: unknown;
let dispatched: Array<[string, unknown[]]> = [];
let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let Strip: typeof import("../conversation/sessionChrome").DeviceMoveStatusStrip;
let MemoryRouter: typeof import("react-router").MemoryRouter;
let dom: any;
let root: any;
let host: HTMLElement;

const batch = (row: Record<string, unknown>, over: Partial<MigrationBatch> = {}): MigrationBatch => ({
  batch_id: "mg-1", to_device_id: "mac", created_at: Date.now() - 15_000, updated_at: Date.now(), cancelled_at: null, wait_for_idle_ms: 60_000,
  concurrency: 1, executor_device_ids: ["mac"], total: 1, done: 0, failed: 0, cancelled: 0, active: 1, queued: 0, state: "running",
  rows: [{ migration_id: "r1", conversation_id: "c1", title: null, short_id: null, direction: "to_local", from_device_id: "box", to_device_id: "mac",
    executor_device_id: "mac", status: "waiting_idle", stage: WAITING_FOR_TURN, error: null, attempt: 1, rereads_wait: true, started_at: Date.now() - 10_000, finished_at: null,
    updated_at: Date.now(), destination_path: null, verification: null, ...row } as any],
  ...over,
});

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "DocumentFragment", "NodeFilter", "HTMLInputElement", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
  mock.module("../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: undefined }) }));
  const realSync = { ...(await import("../../hooks/useSyncCollection")) };
  mock.module("../../hooks/useSyncCollection", () => ({ ...realSync, useSyncCollection: (key: string, _query: unknown, args: unknown) => { if (key === "migrationBatches") feed = args; return {}; } }));
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ MemoryRouter } = await import("react-router"));
  ({ DeviceMoveStatusStrip: Strip } = await import("../conversation/sessionChrome"));
});
afterAll(() => closeDomWindow(dom));

beforeEach(() => {
  dispatched = [];
  useInboxStore.setState({ pending: {}, machineRoster: [{ device_id: "mac", label: "Main Mac", platform: "darwin", online: true }] as any });
  useInboxStore.getState()._setDispatch(async (action: string, args: any) => { dispatched.push([action, args]); return {}; }, { owner });
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  // Radix's focus scope sends its unmount event a tick after the review leaves.
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  host.remove();
  useInboxStore.getState()._clearDispatch(owner);
  useInboxStore.setState({ migrationBatches: null, sessionCommands: {}, sessions: {} });
});

async function show(b: MigrationBatch) {
  useInboxStore.setState({ migrationBatches: [b] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await React.act(async () => root.render(React.createElement(MemoryRouter, null, React.createElement(Strip, { conversationId: "c1" }))));
}
const step = () => host.querySelector("[aria-current=step]")?.textContent;
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
const press = (name: string) => React.act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent === name)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
const review = (part: string) => document.querySelector(`[data-${part}]`) as HTMLElement | null;
const confirm = (part: string) => React.act(async () => { review(part)!.click(); });

test("waiting for the turn: the step, when it is cut, and Move now, which asks first and then shows at once", async () => {
  await show(batch({}));
  expect(step()).toBe("Prepare");
  expect(host.textContent).toMatch(/waiting for this turninterrupts it in (49|50)s/);
  expect(buttons()).toEqual(["Move now", "Cancel"]);
  await press("Move now");
  expect(dispatched).toEqual([]);
  expect(review("switch-review")!.textContent).toContain("Interrupted now");
  await confirm("switch-cancel");
  expect(review("switch-review")).toBeNull();
  expect(dispatched).toEqual([]);
  await press("Move now");
  await confirm("switch-confirm");
  expect(dispatched).toEqual([["moveMigrationNow", ["mg-1", 1]]]);
  expect(host.textContent).toContain("interrupting the turn");
  expect(buttons()).toEqual([]);
});

test("Cancel says so on the press, while the runner still holds the row", async () => {
  await show(batch({}));
  await press("Cancel");
  expect(dispatched[0][0]).toBe("cancelResourceOffload");
  expect(host.textContent).toContain("cancelling");
  expect(buttons()).toEqual([]);
});

test("checking the host: no clock on a turn that is not running, and Cancel only", async () => {
  await show(batch({ stage: "rehearsing the move" }));
  expect(host.textContent).toContain("rehearsing the move");
  expect(host.textContent).not.toMatch(/left|interrupts/);
  expect(buttons()).toEqual(["Cancel"]);
});

test("copying: names the part being copied and how long it has run", async () => {
  await show(batch({ status: "transferring", stage: "copying the conversation" }));
  expect(step()).toBe("Copy");
  expect(host.textContent).toMatch(/copying the conversation1[01]s/);
  expect(buttons()).toEqual([]);
});

test("a move that will not cut the turn only counts down", async () => {
  await show(batch({}, { interrupt_on_timeout: false }));
  expect(host.textContent).toMatch(/waiting for this turn(49|50)s left/);
});

test("a review opened on one attempt closes when the wait it would end is over", async () => {
  await show(batch({}));
  await press("Move now");
  await React.act(async () => useInboxStore.setState({ migrationBatches: [batch({ attempt: 2 })] }));
  expect(review("switch-review")).toBeNull();
  expect(dispatched).toEqual([]);
});

test("a review closed by the end of the wait stays closed when the same attempt waits again", async () => {
  await show(batch({}));
  await press("Move now");
  await React.act(async () => useInboxStore.setState({ migrationBatches: [batch({ status: "quiescing", stage: "stopping the agent" })] }));
  expect(review("switch-review")).toBeNull();
  await React.act(async () => useInboxStore.setState({ migrationBatches: [batch({})] }));
  expect(buttons()).toContain("Move now");
  expect(review("switch-review")).toBeNull();
});

const links = () => [...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
const pair = (b: MigrationBatch): MigrationBatch => ({ ...b, total: 2, rows: [...b.rows, { ...b.rows[0], migration_id: "r2", conversation_id: "c2" }] });

test("one of two sessions moving together: no control that would act on the other, and a way to the page that lists both", async () => {
  await show(pair(batch({})));
  expect(buttons()).toEqual([]);
  expect(links()).toEqual([["All sessions", "/settings/migrate"]]);
  await React.act(async () => useInboxStore.setState({ migrationBatches: [pair(batch({ status: "failed", error: "worktree pull failed", finished_at: Date.now() }))] }));
  expect(host.textContent).toContain("worktree pull failed");
  expect(buttons()).toEqual([]);
  expect(links()).toEqual([["All sessions", "/settings/migrate"]]);
});

test("a failed move: Try again for one session, the review for one that was freeing a machine", async () => {
  const failed = { status: "failed", error: "worktree pull failed", finished_at: Date.now() };
  await show(batch(failed));
  expect(buttons()).toEqual(["Try again"]);
  await React.act(async () => useInboxStore.setState({ migrationBatches: [batch(failed, { resource_offload: {} as any })] }));
  expect(buttons()).toEqual([]);
  expect(links()).toEqual([["Review", "/resources?offload=box"]]);
  expect(dispatched).toEqual([]);
});

test("handed over but refused there: Start there asks that machine again, never a restart, and says so at once", async () => {
  await show(batch({ status: "failed", error: "No local checkout", handed_off: true, finished_at: Date.now() - 1000 }));
  expect(host.textContent).toContain("Main Mac did not start the session · No local checkout");
  expect(buttons()).toEqual(["Start there"]);
  await press("Start there");
  expect(dispatched).toEqual([["startMovedSession", ["mg-1", "r1", 1]]]);
  expect(host.textContent).toContain("asked it to start there");
  expect(buttons()).toEqual([]);
});

test("a message that starts the session, or a move to another machine, takes Start there away", async () => {
  const failed = batch({ status: "failed", error: "No local checkout", handed_off: true, finished_at: Date.now() - 1000 });
  const session = { _id: "c1", owner_device_id: "mac", agent_status: "idle", agent_status_updated_at: Date.now() - 60_000 };
  const set = (over: Record<string, unknown>) => React.act(async () => useInboxStore.setState({ sessions: { c1: { ...session, ...over } } as any }));
  useInboxStore.setState({ sessions: { c1: session } as any });
  await show(failed);
  expect(buttons()).toEqual(["Start there"]);
  await set({ agent_status: "working", agent_status_updated_at: Date.now() });
  expect(host.textContent).toBe("");
  await set({});
  expect(buttons()).toEqual(["Start there"]);
  await set({ owner_device_id: "box" });
  expect(host.textContent).toBe("");
});

test("an offload its destination took and is still starting: no restart, and the feed stays on until the late answer", async () => {
  const offload = { resource_offload: {} as any };
  const row = { status: "failed", handed_off: true, error: "still starting it", finished_at: Date.now() - 1000 };
  await show(batch({ ...row, stage: landedStage("the destination", true) }, offload));
  expect(host.textContent).toContain("Moved to Main Mac · still starting there");
  expect(host.textContent).not.toContain("did not start");
  expect(buttons()).toEqual([]);
  expect(feed).toEqual({});
  await React.act(async () => useInboxStore.setState({ migrationBatches: [batch({ ...row, status: "done", error: null, stage: "running on the destination", finished_at: Date.now() }, offload)] }));
  expect(host.textContent).toContain("Now running on Main Mac");
  expect(feed).toBe("skip");
});

const landed = (ago: number) => batch({ status: "done", stage: `moved to Main Mac; ${RESUME_STILL_QUEUED}`, finished_at: Date.now() - ago });
const click = () => ({ _id: "req-1", conversation_id: "c1", kind: "move", requested_at: Date.now() - 20 * 60_000, to_device_id: "mac", to_label: "Main Mac", to_remote: false });

test("a runner from before Move now is offered Cancel only", async () => {
  await show(batch({ rereads_wait: undefined }));
  expect(host.textContent).toContain("waiting for this turn");
  expect(buttons()).toEqual(["Cancel"]);
});

test("a cancelled move takes its click with it: nothing says the session is still moving, and another move can start", async () => {
  useInboxStore.setState({ sessionCommands: { "req-1": { ...click(), requested_at: Date.now() - 15_000 } } as any });
  await show(batch({}));
  await press("Cancel");
  expect(host.textContent).toContain("cancelling");
  const cancelled_at = useInboxStore.getState().migrationBatches![0].cancelled_at;
  await React.act(async () => useInboxStore.setState({ migrationBatches: [batch({ status: "cancelled", stage: "cancelled before the transfer started", finished_at: Date.now() }, { cancelled_at })] }));
  expect(host.textContent).toBe("");
  expect((useInboxStore.getState().sessionCommands as any)["req-1"]).toBeUndefined();
  // A press after that is a move of its own, which the old cancellation does not swallow.
  await React.act(async () => useInboxStore.setState({ sessionCommands: { "req-2": { ...click(), _id: "req-2", requested_at: Date.now() + 1 } } as any }));
  expect(host.textContent).toContain("Moving session to Main Mac");
});

test("landed but not started there: a warning on Start, and the click stays unconfirmed until it runs", async () => {
  useInboxStore.setState({ sessionCommands: { "req-1": click() } as any });
  await show(landed(60_000));
  expect(host.textContent).toContain("not started there yet");
  expect(step()).toBe("Start");
  expect(buttons()).toEqual([]);
  expect((useInboxStore.getState().sessionCommands as any)["req-1"].confirmed_at).toBeUndefined();
  await React.act(async () => useInboxStore.setState({ migrationBatches: [batch({ status: "done", stage: "running on the destination", finished_at: Date.now() })] }));
  expect(host.textContent).toContain("Now running on Main Mac");
  expect((useInboxStore.getState().sessionCommands as any)["req-1"].confirmed_at).toBeNumber();
});

test("landed and never started: once the notice runs out the click is dropped, with no late failure", async () => {
  useInboxStore.setState({ sessionCommands: { "req-1": click() } as any });
  await show(landed(MIGRATION_FAILED_LINGER_MS + 1000));
  expect(host.textContent).toBe("");
  expect((useInboxStore.getState().sessionCommands as any)["req-1"]).toBeUndefined();
});
