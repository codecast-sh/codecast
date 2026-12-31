import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.test/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  indexedDB,
  IDBKeyRange,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { setupSteps } = await import("../../lib/setupProgress");
// The account's facts come from Convex hooks; everything else here is real.
const steps = setupSteps({
  connected: true,
  teams: [],
  agentFeatures: { on: 6, declined: 0, total: 6 },
  notifications: "granted",
  notifiedElsewhere: false,
  desktopOffered: false,
});
const real = { ...(await import("../../hooks/useSetupProgress")) };
mock.module("../../hooks/useSetupProgress", () => ({
  ...real,
  useSetupProgress: () => ({ steps, done: steps.filter((s) => s.done).length, total: steps.length, team: null, ready: true }),
}));
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { SetupMeter } = await import("../setup/SetupMeter");
const { useInboxStore } = await import("../../store/inboxStore");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

test("the setup card's X dismisses it without opening the checklist, and it stays gone", async () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const meter = () => container.querySelector("[data-setup-meter]");
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => root.render(<MemoryRouter><SetupMeter /></MemoryRouter>));
    return root;
  };
  const root = await mount();
  expect(meter()).not.toBeNull();

  await act(async () => container.querySelector<HTMLButtonElement>("[data-setup-dismiss]")!.click());
  expect(meter()).toBeNull();
  expect(dom.window.document.querySelector("[data-setup-checklist]")).toBeNull();
  await act(async () => root.unmount());

  // Dismissed long ago still counts: it does not come back by itself.
  await act(async () => useInboxStore.getState().updateClientDismissed("setup_meter_dismissed", Date.now() - 90 * 24 * 60 * 60 * 1000));
  const again = await mount();
  expect(meter()).toBeNull();
  await act(async () => again.unmount());
});

test('an old "Hide for a week" press runs out, as it said it would', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const shows = async (hiddenAt: number) => {
    await act(async () => {
      useInboxStore.getState().updateClientDismissed("setup_meter_dismissed", 0);
      useInboxStore.getState().updateClientDismissed("setup_meter", hiddenAt);
    });
    const container = dom.window.document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<MemoryRouter><SetupMeter /></MemoryRouter>));
    const shown = !!container.querySelector("[data-setup-meter]");
    await act(async () => root.unmount());
    return shown;
  };
  expect(await shows(Date.now() - 2 * DAY)).toBe(false);
  expect(await shows(Date.now() - 24 * DAY)).toBe(true);
});
