// The banner a conversation shows while it moves between machines
// (DeviceMoveStatusStrip), mounted over the real store: the step it is on, the
// clock on the wait for its turn, and Move now and Cancel, which must show
// their effect on the press, before the server or the runner answers.
//
// Run: bun test components/__tests__/deviceMoveStrip.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { WAITING_FOR_TURN } from "@codecast/shared/contracts/moveRehearsal";
import type { MigrationBatch } from "../../lib/migrationPlan";

const owner = {};
let dispatched: Array<[string, unknown[]]> = [];
let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let Strip: typeof import("../conversation/sessionChrome").DeviceMoveStatusStrip;
let dom: any;
let root: any;
let host: HTMLElement;

const batch = (row: Record<string, unknown>, over: Partial<MigrationBatch> = {}): MigrationBatch => ({
  batch_id: "mg-1", to_device_id: "mac", created_at: Date.now() - 15_000, updated_at: Date.now(), cancelled_at: null, wait_for_idle_ms: 60_000,
  concurrency: 1, executor_device_ids: ["mac"], total: 1, done: 0, failed: 0, cancelled: 0, active: 1, queued: 0, state: "running",
  rows: [{ migration_id: "r1", conversation_id: "c1", title: null, short_id: null, direction: "to_local", from_device_id: "box", to_device_id: "mac",
    executor_device_id: "mac", status: "waiting_idle", stage: WAITING_FOR_TURN, error: null, attempt: 1, started_at: Date.now() - 10_000, finished_at: null,
    updated_at: Date.now(), destination_path: null, verification: null, ...row } as any],
  ...over,
});

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
  mock.module("../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: undefined }) }));
  const realSync = { ...(await import("../../hooks/useSyncCollection")) };
  mock.module("../../hooks/useSyncCollection", () => ({ ...realSync, useSyncCollection: () => ({}) }));
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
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
  useInboxStore.getState()._clearDispatch(owner);
  useInboxStore.setState({ migrationBatches: null });
});

async function show(b: MigrationBatch) {
  useInboxStore.setState({ migrationBatches: [b] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await React.act(async () => root.render(React.createElement(Strip, { conversationId: "c1" })));
}
const step = () => host.querySelector("[aria-current=step]")?.textContent;
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
const press = (name: string) => React.act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent === name)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });

test("waiting for the turn: the step, the time left, and Move now, which shows at once", async () => {
  await show(batch({}));
  expect(step()).toBe("Prepare");
  expect(host.textContent).toMatch(/waiting for this turn(49|50)s left/);
  expect(buttons()).toEqual(["Move now", "Cancel"]);
  await press("Move now");
  expect(dispatched).toEqual([["moveMigrationNow", ["mg-1"]]]);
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
  expect(host.textContent).not.toContain("left");
  expect(buttons()).toEqual(["Cancel"]);
});

test("copying: names the part being copied and how long it has run", async () => {
  await show(batch({ status: "transferring", stage: "copying the conversation" }));
  expect(step()).toBe("Copy");
  expect(host.textContent).toMatch(/copying the conversation1[01]s/);
  expect(buttons()).toEqual([]);
});
