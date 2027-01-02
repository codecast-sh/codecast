// Settings › Vault access: the Admins only switch. On goes through a review that counts what closes and names who
// loses use; off is one press; a failed press says so until the next one starts.
// Run: cd packages/web && bun test --isolate components/settings/VaultAdminsOnly.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/settings/vault-groups" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  DocumentFragment: dom.window.DocumentFragment,
  KeyboardEvent: dom.window.KeyboardEvent,
  CustomEvent: dom.window.CustomEvent,
  NodeFilter: dom.window.NodeFilter,
  requestAnimationFrame: (f: any) => setTimeout(f, 0),
  cancelAnimationFrame: clearTimeout,
  sessionStorage: dom.window.sessionStorage,
  localStorage: dom.window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// What the server's query answers: the real feeder carries it through the store.
let preview: unknown;
let failure: Error | undefined;
let retries = 0;
const retry = () => { retries++; };
const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: (_q: unknown, args: unknown) => (args === "skip" ? { data: undefined, error: undefined, retry } : { data: failure ? undefined : preview, error: failure, retry }) }));
const realAuth = { ...(await import("../../hooks/useServerAuthSettled")) };
mock.module("../../hooks/useServerAuthSettled", () => ({ ...realAuth, useServerAuthSettled: () => true, useServerIdentityLost: () => false }));

const { VaultAdminsOnly } = await import("./VaultAdminsOnly");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  mock.module("../../hooks/useQueryNoThrow", () => realQuery);
  mock.module("../../hooks/useServerAuthSettled", () => realAuth);
  closeDomWindow(dom);
  restoreGlobals();
});

const TEAM = "t".repeat(32);
const PREVIEW = { on: false, closing: null, shared: [], open: 5, asked: 1, restricted: 2, everyone: 1, loses: ["Ben", "Cat"], stored: true };

async function mount({ on = false, edits = true, fail = false } = {}) {
  const calls: [string, boolean][] = [];
  const errors: unknown[] = [];
  const state = { fail };
  useInboxStore.setState({
    currentUser: { _id: "me" },
    settingsData: {},
    teams: [{ _id: TEAM, name: "Acme", vault_admins_only: on }],
    setVaultAdminsOnly: async (id: string, next: boolean) => {
      calls.push([id, next]);
      if (state.fail) throw new Error("refused");
      useInboxStore.setState({ teams: [{ _id: TEAM, name: "Acme", vault_admins_only: next }] } as any);
    },
  } as any);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<MemoryRouter><VaultAdminsOnly teamId={TEAM} edits={edits} onError={(e) => errors.push(e)} /></MemoryRouter>));
  const sw = () => container.querySelector('[aria-label="Admins only"]') as HTMLButtonElement;
  const press = (el: HTMLElement) => act(async () => { el.click(); });
  const confirm = () => document.querySelector("[data-switch-confirm]") as HTMLButtonElement;
  const status = () => container.querySelector("[data-vault-closing]") as HTMLElement | null;
  return { calls, errors, state, status, sw, press, confirm, unmount: () => act(() => root.unmount()) };
}

test("turning it on shows what closes and who loses use, and only the review's button writes", async () => {
  preview = PREVIEW;
  const m = await mount();
  expect(m.sw().getAttribute("aria-checked")).toBe("false");
  await m.press(m.sw());
  expect(m.calls).toEqual([]);
  const review = document.querySelector("[data-switch-review]")!;
  expect(review.querySelector('[data-switch-figure="secrets become admins only"]')!.textContent).toBe("4");
  // The fifth is a request a member made: it closes and keeps them, and so does one asked for later.
  expect(review.querySelector('[data-switch-row="Open requests"]')!.textContent).toContain("1 close to admins and whoever asked");
  expect(review.querySelector('[data-switch-row="New secrets"]')!.textContent).toContain("whoever asked for it");
  expect(review.querySelector('[data-switch-row="Lose use"]')!.textContent).toContain("Ben, Cat");
  expect(review.querySelector('[data-switch-row="Already restricted"]')!.textContent).toContain("2 stay as they are");
  expect(review.querySelector('[data-switch-row="Everyone can use"]')!.textContent).toContain("1 stay readable by the whole team");
  expect(m.confirm().textContent).toContain("Make admins only");
  await m.press(m.confirm());
  expect(m.calls).toEqual([[TEAM, true]]);
  expect(m.sw().getAttribute("aria-checked")).toBe("true");
  await m.unmount();
});

test("with nothing stored in what closes, the review asks nobody to rotate", async () => {
  preview = { on: false, closing: null, shared: [], open: 0, asked: 0, restricted: 0, everyone: 0, loses: [], stored: false };
  const m = await mount();
  await m.press(m.sw());
  const review = document.querySelector("[data-switch-review]")!;
  expect(review.querySelector('[data-switch-row="Lose use"]')).toBeNull();
  expect(review.querySelector('[data-switch-row="Their copies"]')).toBeNull();
  expect(review.querySelector('[data-switch-row="Open requests"]')).toBeNull();
  expect(review.querySelector('[data-switch-row="Read by agents"]')!.textContent).toContain("The agents of whoever can use it");
  await m.unmount();
});

test("until the count is in, the review cannot be confirmed", async () => {
  preview = undefined;
  const m = await mount();
  await m.press(m.sw());
  expect(m.confirm().disabled).toBe(true);
  await m.unmount();
});

test("turning it off is one press", async () => {
  const m = await mount({ on: true });
  await m.press(m.sw());
  expect(document.querySelector("[data-switch-review]")).toBeNull();
  expect(m.calls).toEqual([[TEAM, false]]);
  await m.unmount();
});

test("a member sees the switch and cannot press it", async () => {
  const m = await mount({ edits: false });
  expect(m.sw().disabled).toBe(true);
  await m.unmount();
});

test("a failed press reports its error, and the next press clears it first", async () => {
  const m = await mount({ on: true, fail: true });
  await m.press(m.sw());
  expect(m.errors[0]).toBeNull();
  expect(String(m.errors[1])).toContain("refused");
  expect(m.sw().getAttribute("aria-checked")).toBe("true");
  m.state.fail = false;
  await m.press(m.sw());
  expect(m.errors.slice(2)).toEqual([null]);
  expect(m.sw().getAttribute("aria-checked")).toBe("false");
  await m.unmount();
});

test("a count that failed says so and is asked again from the review; nothing can be confirmed meanwhile", async () => {
  failure = new Error("timed out");
  retries = 0;
  const m = await mount();
  expect(m.status()!.textContent).toContain("Status didn't load");
  await m.press(m.sw());
  expect(m.confirm().disabled).toBe(true);
  expect(m.confirm().textContent).toContain("Count didn't load");
  await m.press(document.querySelector("[data-switch-row-act]") as HTMLElement);
  expect(retries).toBe(1);
  expect(m.calls).toEqual([]);
  failure = undefined;
  await m.unmount();
});

test("someone the server no longer takes for an admin is told so, not left waiting", async () => {
  preview = null;
  const m = await mount();
  await m.press(m.sw());
  expect(m.confirm().disabled).toBe(true);
  expect(m.confirm().textContent).toContain("Admins only can do this");
  await m.unmount();
});

test("on is not yet closed: the row counts what is left, and a closing that stopped resumes", async () => {
  // Pressed, and the server's answer still from before.
  preview = PREVIEW;
  let m = await mount({ on: true });
  expect(m.status()!.textContent).toBe("Closing · 5 left");
  await m.unmount();

  preview = { ...PREVIEW, on: true, closing: { left: 3, stopped: true } };
  m = await mount({ on: true });
  expect(m.status()!.dataset.vaultClosing).toBe("stopped");
  expect(m.status()!.textContent).toContain("Stopped · 3 still open");
  await m.press(m.status()!.querySelector("button")!);
  expect(m.calls).toEqual([[TEAM, true]]);
  await m.unmount();

  // Turned off while the last of it was followed through: resuming keeps it off.
  preview = { ...PREVIEW, closing: { left: 0, stopped: true } };
  m = await mount({ on: false });
  await m.press(m.status()!.querySelector("button")!);
  expect(m.calls).toEqual([[TEAM, false]]);
  await m.unmount();

  preview = { ...PREVIEW, on: true };
  m = await mount({ on: true });
  expect(m.status()).toBeNull();
  await m.unmount();
});

test("closed, it reads as the default for new secrets and keeps naming what the whole team can still use", async () => {
  const shared = Array.from({ length: 7 }, (_, i) => ({ short_id: `sec-${i}`, name: `shared-${i}` }));
  preview = { ...PREVIEW, on: true, open: 0, everyone: 7, shared };
  let m = await mount({ on: true });
  const still = () => document.querySelector("[data-vault-still-shared]")!;
  expect(still().textContent).toContain("Default for new secrets");
  expect(still().textContent).toContain("7 open to the whole team");
  expect(still().querySelector('a[href="/vault?s=sec-0"]')!.textContent).toBe("shared-0");
  expect(still().textContent).toContain("+1");
  await m.unmount();

  // Nothing shared, and a member, who is not told which: the default alone.
  preview = { ...PREVIEW, on: true };
  for (const edits of [true, false]) {
    m = await mount({ on: true, edits });
    expect(still().textContent).toBe("Default for new secrets");
    await m.unmount();
  }
});
