// The setup flow's Agents step, right after `cast auth` connected this
// computer from the terminal: the machine's first heartbeat is seconds away,
// so the step waits for it instead of handing out the install command again.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/start", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const convex = await import("convex/react");
mock.module("convex/react", () => ({
  ...convex,
  useMutation: () => async () => ({ token: "setup_tok_123456", expiresAt: Date.now() + 3_600_000 }),
  useAction: () => async () => null,
  useQueries: (queries: Record<string, unknown>) => Object.fromEntries(Object.keys(queries).map((k) => [k, true])),
}));
const deviceBadge = await import("../../DeviceBadge");
mock.module("../../DeviceBadge", () => ({ ...deviceBadge, useDevices: () => ({ devices: [] }) }));
const featureChoice = await import("../../../hooks/useAgentFeatureChoice");
mock.module("../../../hooks/useAgentFeatureChoice", () => ({ ...featureChoice, useAvailableAgentFeatures: () => [] }));
const browserPermissions = await import("../BrowserPermissions");
mock.module("../BrowserPermissions", () => ({ ...browserPermissions, BrowserPermissions: () => null }));

const { ConnectStep } = await import("../ConnectStep");
const { CLI_CONNECTED_KEY } = await import("../../../lib/cliConnected");

let root: Root;
const choice = { chosen: new Set<string>(), onToggle: () => {}, onToggleAll: () => {} } as any;
const render = async () => {
  await act(async () => root.render(<ConnectStep choice={choice} />));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  sessionStorage.removeItem(CLI_CONNECTED_KEY);
  delete (window as any).__CODECAST_ELECTRON__;
});
afterEach(async () => { await act(async () => root.unmount()); });

test("with no machine connected, the step hands out the install command", async () => {
  await render();
  expect(text()).toContain("Connect this computer");
  expect(text()).toContain("codecast.sh/install");
});

test("a terminal that just connected through cast auth is waited for, not asked to install again", async () => {
  sessionStorage.setItem(CLI_CONNECTED_KEY, String(Date.now()));
  await render();
  expect(text()).not.toContain("Connect this computer");
  expect(text()).not.toContain("codecast.sh/install");
  expect(text()).toContain("Waiting for this computer");
});
