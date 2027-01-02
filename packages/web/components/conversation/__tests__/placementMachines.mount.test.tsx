import { dom, w, restoreGlobals } from "../../__tests__/fixtures/composeDom";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

// The composer's "where it runs" menu over a laptop and a cloud host: the cloud row moves this session alone, a machine row is
// kept for the next session, and the button names the host whenever its placement word does not.
// Run: bun test --isolate components/conversation/__tests__/placementMachines.mount.test.tsx

const now = Date.now();
const laptop = { _id: "dev_laptop", device_id: "dev-laptop", display_name: "Laptop", label: "macOS laptop.local", platform: "darwin", online: true, is_remote: false, last_seen: now, local_project_roots: ["/Users/me/src/app"] };
const host = { _id: "dev_host", device_id: "dev-host", display_name: "Cloud Box", label: "Linux - box", platform: "linux", online: true, is_remote: true, last_seen: now, local_project_roots: [], cloud_host: { at: now, managed_by: "dev-laptop", state: "running" } };
const realMachines = { ...(await import("../../../hooks/useSessionMachines")) };
mock.module("../../../hooks/useSessionMachines", () => ({ ...realMachines, useSessionMachines: () => [laptop, host] }));

import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

const st = () => useInboxStore.getState() as any;
const lastPicked = () => st().clientState.ui?.last_picked_device_id ?? null;
const target = (id: string) => st().sessions[id]?.target_device_id ?? null;
let cleanup: (() => Promise<void>) | null = null;

beforeEach(() => {
  st()._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, isolatedWorktreeMode: false, currentUser: { _id: "user_place", name: "Tester" }, clientState: { ...st().clientState, ui: { ...st().clientState.ui, last_picked_device_id: undefined } } } as any);
});
afterEach(async () => { await cleanup?.(); cleanup = null; });

/** A blank composer over a new stub, its placement menu in the foot. */
async function blank(id: string, agent = "claude_code") {
  await cleanup?.();
  useInboxStore.setState({ sessions: { ...st().sessions, [id]: { _id: id, agent_type: agent, message_count: 0, project_path: "/Users/me/src/app", git_root: "/Users/me/src/app" } } } as any);
  const { ProjectSwitcher } = await import("../sessionControls");
  const container = w.document.createElement("div");
  const slot = w.document.createElement("div");
  w.document.body.append(container, slot);
  const root = createRoot(container);
  await act(async () => { root.render(<ConvexProvider client={fakeConvex()}><ProjectSwitcher conversation={{ _id: id } as any} headline modeSlot={slot} /></ConvexProvider>); });
  cleanup = async () => { await act(async () => root.unmount()); container.remove(); slot.remove(); };
  const trigger = () => slot.querySelector("button[title='Where this session runs']") as HTMLElement;
  const pick = async (match: (row: HTMLElement) => boolean) => {
    await act(async () => { trigger().dispatchEvent(new w.PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
    const row = ([...w.document.querySelectorAll("[role^=menuitem]")] as HTMLElement[]).find(match)!;
    expect(row).toBeTruthy();
    await act(async () => { row.dispatchEvent(new w.MouseEvent("click", { bubbles: true })); });
  };
  return { words: () => trigger().textContent ?? "", pick };
}
const cloudRow = (row: HTMLElement) => !row.dataset.machineOption && !!row.textContent?.includes("Cloud Box");
const machineRow = (row: HTMLElement) => row.dataset.machineOption === "dev-host";

test("the cloud row moves this session and leaves the machine the next one starts on", async () => {
  const first = await blank("stubplacementoneabcdefghij");
  const start = target("stubplacementoneabcdefghij");
  expect(start).toBe("dev-laptop");
  await first.pick(cloudRow);
  expect(target("stubplacementoneabcdefghij")).toBe("dev-host");
  expect(first.words()).toContain("Cloud Box");
  expect(lastPicked()).toBeNull();

  await blank("stubplacementtwoabcdefghij");
  expect(target("stubplacementtwoabcdefghij")).toBe("dev-laptop");
});

test("a machine row is kept for the next session", async () => {
  const first = await blank("stubplacementoneabcdefghij");
  await first.pick(machineRow);
  expect(lastPicked()).toBe("dev-host");
  await blank("stubplacementtwoabcdefghij");
  expect(target("stubplacementtwoabcdefghij")).toBe("dev-host");
});

test("an agent with a cloud of its own, sent to a cloud host, names that host on the button", async () => {
  const codex = await blank("stubplacementcodexabcdefgh", "codex");
  expect(codex.words()).not.toContain("Cloud Box");
  await codex.pick(machineRow);
  expect(target("stubplacementcodexabcdefgh")).toBe("dev-host");
  expect(codex.words()).toContain("Cloud Box");
});
