import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { toast } from "sonner";
import { replaceGlobals } from "../../../test-helpers/globals";
import { useInboxStore } from "../../../store/inboxStore";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, CustomEvent: dom.window.CustomEvent, HTMLInputElement: dom.window.HTMLInputElement, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
// After the globals: Radix picks its layout effect at import time, and without
// a document it picks a no-op, so a dialog's portal would never mount.
const { AccountHarness, createAccountClient, localDevice, otherDevice, seedAccounts } = await import("./accountLocalMachine");
const realFetch = globalThis.fetch;
const requests: string[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let account: ReturnType<typeof createAccountClient>;
const settle = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const mount = (identityOnly = false) => act(() => root.render(<AccountHarness client={account.client} identityOnly={identityOnly} />));
const docButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text);
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text);
const chipAccount = () => host.querySelector("[aria-label^='Claude']")?.getAttribute("aria-label")?.match(/"(.*?)"/)?.[1];
const hover = () => act(() => host.firstElementChild!.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true })));
const cache = (deviceId = localDevice.device_id) => sessionStorage.setItem("cast_term_endpoint", JSON.stringify({ port: 45123, token: "local-fixture", deviceId, tmux: true }));
const reply = (_input: any, init: any) => {
  const authorization = new Headers(init?.headers).get("Authorization")!;
  requests.push(authorization);
  return Response.json(authorization === "Bearer local-fixture" ? { tmux: true, sessions: [] } : {}, { status: authorization === "Bearer local-fixture" ? 200 : 401 });
};
beforeEach(async () => {
  await act(() => seedAccounts());
  localStorage.clear(); sessionStorage.clear(); requests.length = 0;
  account = createAccountClient();
  globalThis.fetch = (async (input, init) => reply(input, init)) as typeof fetch;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(() => { useInboxStore.setState({ profileSignIn: null }); root.unmount(); }); host.remove(); globalThis.fetch = realFetch; });
afterAll(() => { dom.window.close(); restore(); });

test("two online Macs sharing a port: authenticate local before showing controls, then route sign-in and relaunch locally", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => release = resolve);
  globalThis.fetch = (async (input, init) => { await held; return reply(input, init); }) as typeof fetch;
  await mount();
  expect(host.textContent).toBe("accounts");
  await hover();
  expect(button("sign in again")).toBeUndefined();
  await settle(450);
  await act(async () => { release(); await held; });
  await settle();
  await hover();
  expect(host.textContent).toContain(localDevice.label);
  expect(host.textContent).not.toContain("other@example.com");
  expect(requests).toEqual(["Bearer other-fixture", "Bearer local-fixture"]);
  // The sign-in runs in a window-level dialog, so it outlives the hover panel.
  await act(() => button("sign in again")!.click());
  await settle();
  expect(account.mutations.at(-1)).toEqual({ name: "accountSwitch:requestLoginFlow", args: { device_id: "local-mac", profile: "local" } });
  expect(document.body.textContent).toContain("Sign in to local@example.com");
  expect(document.body.textContent).toContain(`asking ${localDevice.label} to open the page`);
  const pendingFlow = { status: "pending" as const, profile: "local", email: "local@example.com", started_at: Date.now(), url: "https://claude.ai/oauth/authorize?code=true" };
  await act(() => seedAccounts([{ ...localDevice, login_flow: pendingFlow }, otherDevice]));
  expect(host.textContent).toContain(`sign-in pending on ${localDevice.label}`);
  expect(document.body.textContent).toContain("waiting for the sign-in");
  expect(document.body.textContent).toContain(`Not at ${localDevice.label}?`);
  await act(() => docButton("page didn't open? relaunch")!.click());
  await settle();
  expect(account.mutations.at(-1)).toEqual({ name: "accountSwitch:requestLoginFlow", args: { device_id: "local-mac", profile: "local", force: true } });
  await act(() => seedAccounts([{ ...localDevice, login_flow: { ...pendingFlow, started_at: Date.now() + 1, status: "confirmed" as const, finished_at: Date.now() + 2 } }, otherDevice]));
  expect(document.body.textContent).toContain("Signed in as local@example.com");
}, 30_000);

test("account switching targets the local machine; the recovery mode is the person's", async () => {
  cache(); await mount(); await settle(); await hover();
  await act(() => button("switch →")!.click());
  expect(account.mutations.at(-1)).toEqual({ name: "accountSwitch:requestAccountSwitch", args: { device_id: "local-mac", profile: "backup", continue_blocked: false } });
  await act(() => seedAccounts([otherDevice, { ...localDevice, active_email: "backup@example.com" }]));
  await act(() => button("Continue, and switch accounts automatically")!.click());
  expect(account.mutations.at(-1)).toEqual({ name: "accountSwitch:setRecoveryMode", args: { mode: "auto" } });
});

test("the Codex login switches by itself, on its own row", async () => {
  const codex = { active_email: "local@example.com", can_switch: true, profiles: [{ name: "one", email: "local@example.com" }, { name: "two", email: "codex-two@example.com" }] };
  const withCodex = (patch: object = {}) => [otherDevice, { ...localDevice, profiles: [], codex_accounts: { ...codex, ...patch } }] as any;
  cache(); await mount(); await act(() => seedAccounts(withCodex())); await settle(); await hover();
  // A running Codex session moves at its next turn, so nothing here says it stays.
  expect(button("switch →")!.title).toContain("the next one uses the new account");
  await act(() => button("switch →")!.click());
  expect(account.mutations.at(-1)).toEqual({ name: "accountSwitch:requestAccountSwitch", args: { device_id: "local-mac", profile: "two", continue_blocked: false, provider: "codex" } });
  expect(host.textContent).toContain("switching…");
  // The Claude login is untouched by it: only the Codex heartbeat settles this switch.
  await act(() => seedAccounts(withCodex({ active_email: "codex-two@example.com" })));
  await settle();
  expect(host.textContent).not.toContain("switching…");
  expect(host.textContent).toMatch(/Now using two\. A Codex turn already running finishes on the old account; the next one uses the new account\./);
  expect(host.innerHTML).not.toContain("keep the account they started on");
  // A daemon from before Codex switching gets no control.
  await act(() => seedAccounts(withCodex({ can_switch: undefined })));
  await settle();
  expect(button("switch →")).toBeUndefined();
});

test("an automatic Codex switch says why, beside an older Claude decision", async () => {
  const at = Date.now() - 60_000;
  const state = (patch: object) => [otherDevice, { ...localDevice, auto_switch_state: { last_action: "codex_switch:next", last_action_at: at, ...patch } }] as any;
  const codex_decision = { kind: "switch", at, from_email: "one@example.com", target_email: "next@example.com", target_percent: 5, parked_count: 2, pegged_window: "Session (5h)" };
  const sentence = "Session (5h) hit its limit on one@example.com, parking 2 sessions. Switched Codex to next@example.com (5% used), where they continue.";
  cache(); await mount(); await settle(); await hover();
  await act(() => seedAccounts(state({ codex_decision, last_decision: { kind: "switch", at: at - 86_400_000, target_email: "backup@example.com" } })));
  expect(host.textContent).toContain(sentence);
  expect(host.textContent).toContain("switched to backup@example.com");
  await act(() => seedAccounts(state({ codex_decision })));
  expect(host.textContent).toContain(sentence);
  expect(host.textContent).not.toContain("codex_switch");
});

test("offline local inventory stays visible without sign-in, mint or switch controls; reconnect never selects the other Mac", async () => {
  cache(); await mount(); await settle(); await hover();
  await act(() => { account.connect(false); seedAccounts([otherDevice, { ...localDevice, online: false }]); });
  expect(host.textContent).toContain(localDevice.label);
  expect(button("sign in again")).toBeUndefined();
  expect(button("mint token")).toBeUndefined();
  expect(button("switch →")).toBeUndefined();
  await act(() => { account.connect(true); seedAccounts(); });
  await settle();
  expect(host.textContent).toContain(localDevice.label);
  expect(button("sign in again")).toBeDefined();
});

test("failed discovery leaves settings available and focus retries without overlapping probes", async () => {
  globalThis.fetch = (async () => Response.json({}, { status: 401 })) as typeof fetch;
  await mount(); await settle(450);
  expect(host.textContent).toBe("accounts");
  await act(() => button("accounts")!.click());
  expect(useInboxStore.getState().settingsModalSection).toBe("claude-accounts");
  cache();
  let release!: () => void;
  const held = new Promise<void>(resolve => release = resolve);
  let probes = 0;
  globalThis.fetch = (async (input, init) => { probes++; await held; return reply(input, init); }) as typeof fetch;
  await act(() => { window.dispatchEvent(new dom.window.Event("focus")); window.dispatchEvent(new dom.window.Event("online")); });
  expect(probes).toBe(1);
  await act(async () => { release(); await held; }); await settle();
  expect(chipAccount()).toBe("local");
});

test("signed-out and changed viewers cannot receive a stale discovery result", async () => {
  seedAccounts([], null); await mount(true);
  expect(host.textContent).toBe("unresolved");
  expect(account.mutations).toHaveLength(0);
  cache();
  let release!: () => void;
  const held = new Promise<void>(resolve => release = resolve);
  globalThis.fetch = (async (input, init) => { await held; return reply(input, init); }) as typeof fetch;
  await act(() => seedAccounts());
  await act(() => { account.connect(false); seedAccounts([otherDevice], "viewer-two"); });
  await act(async () => { release(); await held; }); await settle();
  expect(host.textContent).toBe("unresolved");
});

test("terminal development overrides do not stand in for a real local device", async () => {
  localStorage.setItem("CAST_TERM_ENDPOINT", "45123:fixture");
  await mount(true); await settle();
  expect(host.textContent).toBe("unresolved");
  expect(requests).toHaveLength(0);
});


test("a cold disconnected mount waits for connection before discovering the local machine", async () => {
  account.connect(false); cache();
  await mount(true);
  expect(host.textContent).toBe("unresolved");
  expect(requests).toHaveLength(0);
  await act(() => account.connect(true)); await settle();
  expect(host.textContent).toBe("local-mac");
});

test("inventory arriving after mount is resolved locally and disappearing inventory never falls back", async () => {
  useInboxStore.setState({ settingsData: {} }); cache();
  await mount();
  expect(host.textContent).toBe("accounts");
  expect(requests).toHaveLength(0);
  await act(() => seedAccounts()); await settle();
  expect(chipAccount()).toBe("local");
  await act(() => seedAccounts([otherDevice]));
  expect(host.textContent).toBe("accounts");
});

test("an unavailable local daemon is discovered by the scheduled retry without a browser event", async () => {
  const schedule = globalThis.setTimeout;
  let retry: (() => void) | undefined;
  globalThis.setTimeout = ((callback: () => void, delay: number, ...args: any[]) => {
    const timer = schedule(callback, delay, ...args);
    if (delay === 30_000) retry = () => { clearTimeout(timer); callback(); };
    return timer;
  }) as typeof setTimeout;
  try {
    globalThis.fetch = (async () => Response.json({}, { status: 401 })) as typeof fetch;
    await mount(true); await settle(450);
    expect(host.textContent).toBe("unresolved");
    expect(retry).toBeDefined();
    cache();
    globalThis.fetch = (async (input, init) => reply(input, init)) as typeof fetch;
    await act(() => retry!()); await settle();
    expect(host.textContent).toBe("local-mac");
  } finally {
    globalThis.setTimeout = schedule;
  }
});
