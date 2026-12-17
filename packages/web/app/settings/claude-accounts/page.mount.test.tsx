// Settings › Claude accounts after a token switch: sessions run on "work",
// while the machine's own login is still "ankit". Removing "ankit" is refused
// by the server (removeAccountProfile, ct-112708), so its row offers no Remove;
// every other saved login keeps one, and Remove on them still asks the server.
// Run: cd packages/web && bun test app/settings/claude-accounts/page.mount.test.tsx
import { test } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "../../../components/__tests__/mockInboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

restoreInboxStoreAfterAll();
import assert from "node:assert/strict";

async function verify() {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/settings/claude-accounts", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "getComputedStyle", "ResizeObserver"]) {
    const value = (dom.window as any)[key];
    if (value !== undefined) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const { mock } = await import("bun:test");
  const React = await import("react");
  const { act } = React;

  const device = {
    device_id: "mac", label: "Ankit's Mac", is_remote: false, online: true, auto_switch: false,
    active_email: "ankit@example.com", launch_profile: "work",
    profiles: [
      { name: "ankit", email: "ankit@example.com" },
      // Sessions run on work's minted token: the token switch.
      { name: "work", email: "work@example.com", setup_token: { stored_at: Date.now(), expires_at: Date.now() + 365 * 86_400_000 } },
      { name: "spare", email: "spare@example.com" },
    ],
  };
  const calls: string[] = [];
  const state: any = { currentUser: { _id: "u_me" }, teams: [], machineRoster: [] };
  const useInboxStore = Object.assign((sel: any) => sel(state), { getState: () => state, setState: () => {} });
  mock.module("../../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore, useTrackedStore: () => state }));
  mock.module("../../../hooks/useSyncSettings", () => ({ useSettingsData: () => ({ data: { devices: [device] } }) }));
  mock.module("../../../hooks/useSyncAccountPool", () => ({ useSyncAccountPool: () => {}, useAccountPool: () => [] }));
  mock.module("../../../hooks/useMachineAccountSwitch", () => ({ useMachineAccountSwitch: () => ({ switching: null, switchTo: async () => {} }) }));
  // Neither the machine grid nor the recovery picker is what this test reads.
  mock.module("../../../components/settings/AccountMachineGrid", () => ({ AccountMachineGrid: () => null }));
  const realToggles = { ...(await import("../../../hooks/useAccountRecoveryToggles")) };
  mock.module("../../../hooks/useAccountRecoveryToggles", () => ({ ...realToggles, useAccountRecoveryToggles: () => ({ recovery: null }) }));
  const realRecovery = { ...(await import("../../../components/RecoveryModeSelect")) };
  mock.module("../../../components/RecoveryModeSelect", () => ({ ...realRecovery, RecoveryModeSelect: () => null }));
  mock.module("sonner", () => ({ toast: Object.assign(() => {}, { success: () => {}, error: () => {}, info: () => {} }) }));
  const convexReact = await import("convex/react");
  const { getFunctionName } = await import("convex/server");
  mock.module("convex/react", () => ({
    ...convexReact,
    useMutation: (ref: any) => async (args: any) => { calls.push(`${getFunctionName(ref).replace(/^.*[:.]/, "")}:${JSON.stringify(args)}`); return {}; },
    useQuery: () => undefined,
  }));

  const { createRoot } = await import("react-dom/client");
  const { default: Page } = await import("./page");
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(React.createElement(Page)); });

  // Each profile's row, found by its name cell.
  const rowOf = (name: string) => {
    const cell = [...document.querySelectorAll("span[title]")].find((s) => s.textContent === name);
    assert.ok(cell, `a row for ${name}`);
    return cell!.closest("div.px-4") as HTMLElement;
  };
  const removeIn = (name: string) => rowOf(name).querySelector<HTMLButtonElement>('button[aria-label="Remove this profile from the machine"]');

  assert.equal(removeIn("ankit"), null, "the machine's own login offers no Remove");
  assert.match(rowOf("work").textContent ?? "", /active/, "sessions run on work");
  assert.equal(removeIn("work"), null, "the active row never had one");
  const spare = removeIn("spare");
  assert.ok(spare, "another saved login keeps its Remove");

  // Remove on that row still reaches the server.
  await act(async () => { spare!.click(); });
  const confirm = [...rowOf("spare").querySelectorAll("button")].find((b) => b.textContent === "Remove");
  assert.ok(confirm, "Remove asks to confirm");
  await act(async () => { confirm!.click(); });
  assert.deepEqual(calls, ['removeAccountProfile:{"name":"spare","device_id":"mac"}']);

  await act(async () => { root.unmount(); });
  closeDomWindow(dom.window as any);
}

test("the machine's own login has no Remove while sessions run on another account; the rest keep theirs", async () => {
  await verify();
});
