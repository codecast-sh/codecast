import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A browser tab (no desktop bridge) where notifications are undecided and the
// person answers the browser's prompt with Block.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.test/inbox" });
const FakeNotification = {
  permission: "default" as NotificationPermission,
  requestPermission: async () => (FakeNotification.permission = "denied"),
};
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Notification: FakeNotification,
  indexedDB,
  IDBKeyRange,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// Loaded after the globals: these decide at import or first use whether a DOM exists.
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { SetupChecklist } = await import("../setup/SetupMeter");
const { setupSteps } = await import("../../lib/setupProgress");
const { permissionHint } = await import("../../lib/osPermissions");
const { useOsPermission } = await import("../../hooks/useOsPermissions");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// The checklist as SetupMeter feeds it, with only the notifications fact live. Agent
// features count as on, since that step's button needs a Convex client.
function Checklist() {
  const { readiness } = useOsPermission("notifications");
  const steps = setupSteps({
    connected: true,
    teams: [],
    agentFeatures: { on: 6, declined: 0, total: 6 },
    notifications: readiness,
    notifiedElsewhere: false,
    desktopOffered: false,
  });
  return <SetupChecklist steps={steps} team={null} done={steps.filter((s) => s.done).length} total={steps.length} />;
}

test("blocked in the browser, the notifications step says where to allow them and has no dead button", async () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const row = () => container.querySelector('[data-setup-step="notifications"]')!;
  const buttons = () => [...row().querySelectorAll("button, a")].map((b) => b.textContent);
  try {
    await act(async () => root.render(<MemoryRouter><Checklist /></MemoryRouter>));
    expect(buttons()).toEqual(["Turn on"]);

    await act(async () => row().querySelector("button")!.click());
    expect(FakeNotification.permission).toBe("denied");
    expect(row().hasAttribute("data-done")).toBe(false);

    // A page cannot open the browser's site settings, so a button here does nothing.
    expect(buttons()).toEqual([]);
    expect(row().textContent).toContain(permissionHint("notifications", "off")!);
  } finally {
    await act(async () => root.unmount());
  }
});

test("allowed later in the site settings, the open checklist marks the step done", async () => {
  FakeNotification.permission = "denied";
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const row = () => container.querySelector('[data-setup-step="notifications"]')!;
  const count = () => Number(container.textContent!.match(/(\d+) of \d+/)![1]);
  try {
    await act(async () => root.render(<MemoryRouter><Checklist /></MemoryRouter>));
    expect(row().textContent).toContain(permissionHint("notifications", "off")!);
    const before = count();

    FakeNotification.permission = "granted";
    await act(async () => { dom.window.dispatchEvent(new dom.window.Event("focus")); });
    expect(row().hasAttribute("data-done")).toBe(true);
    expect(count()).toBe(before + 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("off in the desktop app, the button opens System Settings", async () => {
  const opened: string[] = [];
  (dom.window as any).__CODECAST_ELECTRON__ = {
    getOsPermissions: async () => ({ notifications: "off" }),
    openOsPermissionSettings: async (kind: string) => { opened.push(kind); },
  };
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const row = () => container.querySelector('[data-setup-step="notifications"]')!;
  try {
    await act(async () => root.render(<MemoryRouter><Checklist /></MemoryRouter>));
    expect(row().querySelector("button")!.textContent).toBe("Open settings");
    await act(async () => row().querySelector("button")!.click());
    expect(opened).toEqual(["notifications"]);
  } finally {
    await act(async () => root.unmount());
    delete (dom.window as any).__CODECAST_ELECTRON__;
  }
});
