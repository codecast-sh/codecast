// Settings › Vault access: the Admins only switch. On goes through a review that counts what closes and names who
// loses use; off is one press; a failed press says so until the next one starts.
// Run: cd packages/web && bun test --isolate components/settings/VaultAdminsOnly.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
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

let preview: unknown;
const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: (_q: unknown, args: unknown) => ({ data: args === "skip" ? undefined : preview }) }));

const { VaultAdminsOnly } = await import("./VaultAdminsOnly");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  mock.module("../../hooks/useQueryNoThrow", () => realQuery);
  closeDomWindow(dom);
  restoreGlobals();
});

const PREVIEW = { open: 5, restricted: 2, everyone: 1, loses: ["Ben", "Cat"], stored: true };

async function mount({ on = false, edits = true, fail = false } = {}) {
  const calls: [string, boolean][] = [];
  const errors: unknown[] = [];
  const state = { fail };
  useInboxStore.setState({
    teams: [{ _id: "team1", name: "Acme", vault_admins_only: on }],
    setVaultAdminsOnly: async (id: string, next: boolean) => {
      calls.push([id, next]);
      if (state.fail) throw new Error("refused");
      useInboxStore.setState({ teams: [{ _id: "team1", name: "Acme", vault_admins_only: next }] } as any);
    },
  } as any);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<VaultAdminsOnly teamId="team1" edits={edits} onError={(e) => errors.push(e)} />));
  const sw = () => container.querySelector('[aria-label="Admins only"]') as HTMLButtonElement;
  const press = (el: HTMLElement) => act(async () => { el.click(); });
  const confirm = () => document.querySelector("[data-switch-confirm]") as HTMLButtonElement;
  return { calls, errors, state, sw, press, confirm, unmount: () => act(() => root.unmount()) };
}

test("turning it on shows what closes and who loses use, and only the review's button writes", async () => {
  preview = PREVIEW;
  const m = await mount();
  expect(m.sw().getAttribute("aria-checked")).toBe("false");
  await m.press(m.sw());
  expect(m.calls).toEqual([]);
  const review = document.querySelector("[data-switch-review]")!;
  expect(review.querySelector('[data-switch-figure="secrets become admins only"]')!.textContent).toBe("5");
  expect(review.querySelector('[data-switch-row="Lose use"]')!.textContent).toContain("Ben, Cat");
  expect(review.querySelector('[data-switch-row="Already restricted"]')!.textContent).toContain("2 stay as they are");
  expect(review.querySelector('[data-switch-row="Everyone can use"]')!.textContent).toContain("1 stay readable by the whole team");
  expect(m.confirm().textContent).toContain("Make admins only");
  await m.press(m.confirm());
  expect(m.calls).toEqual([["team1", true]]);
  expect(m.sw().getAttribute("aria-checked")).toBe("true");
  await m.unmount();
});

test("with nothing stored in what closes, the review asks nobody to rotate", async () => {
  preview = { open: 0, restricted: 0, everyone: 0, loses: [], stored: false };
  const m = await mount();
  await m.press(m.sw());
  const review = document.querySelector("[data-switch-review]")!;
  expect(review.querySelector('[data-switch-row="Lose use"]')).toBeNull();
  expect(review.querySelector('[data-switch-row="Their copies"]')).toBeNull();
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
  expect(m.calls).toEqual([["team1", false]]);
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
