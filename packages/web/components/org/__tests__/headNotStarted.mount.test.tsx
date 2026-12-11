// ct-108886: after "Hire and start", the org panel waits for the Head of
// People's session. When the viewer hosts it and none of their machines is
// online, the wait names that and offers the way on (connecting a machine);
// with a machine online, or for someone else's hire, it stays the plain note.
// Run: cd packages/web && bun test --isolate components/org/__tests__/headNotStarted.mount.test.tsx
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/org" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});

// The roster's feeder needs a Convex client; the store's roster is what the note reads.
const realSync = { ...(await import("../../../hooks/useSyncDevices")) };
mock.module("../../../hooks/useSyncDevices", () => ({ ...realSync, useSyncDevices: () => {} }));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { HeadNotStarted } = await import("../OrgPanel");

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
const head = { name: "Head of People", host_user_id: "u_sam" } as any;

async function mount(me: string, roster: { device_id: string; online: boolean; is_remote?: boolean }[]) {
  useInboxStore.setState({ currentUser: { _id: me, name: "Sam" } as any, machineRoster: roster as any });
  root = createRoot(host);
  await act(() => root!.render(<MemoryRouter><HeadNotStarted head={head} /></MemoryRouter>));
  return host.textContent ?? "";
}

afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("the host with no machine online is told so and can connect one", async () => {
  const text = await mount("u_sam", []);
  expect(text).toContain("No machine online");
  expect(host.querySelector<HTMLAnchorElement>("[data-org-panel-connect]")?.getAttribute("href")).toBe("/settings/cli");
});

test("an offline laptop and an online cloud box still leave the host waiting for a machine", async () => {
  await mount("u_sam", [{ device_id: "mac", online: false }, { device_id: "box", online: true, is_remote: true }]);
  expect(host.querySelector("[data-org-panel-no-machine]")).not.toBeNull();
});

test("with the host's machine online the note says it has not started yet, with no connect action", async () => {
  const text = await mount("u_sam", [{ device_id: "mac", online: true }]);
  expect(text).toContain("has not started yet");
  expect(host.querySelector("[data-org-panel-connect]")).toBeNull();
});

test("someone else's hire never shows the viewer's own machine status", async () => {
  const text = await mount("u_ana", []);
  expect(text).toContain("has not started yet");
  expect(host.querySelector("[data-org-panel-connect]")).toBeNull();
});
