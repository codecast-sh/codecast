// Settings › Profile: the hide-my-email switch, off until turned on (users.hide_email), over the real store and its dispatch.
// Run: cd packages/web && bun test --isolate components/settings/HideEmailRow.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/settings/profile" });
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

const { HideEmailRow } = await import("./HideEmailRow");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const LABEL = "Hide my email from teammates";
const owner = {};
let calls: { action: string; args: unknown[] }[] = [];
let refuse: ((fail: () => void) => void) | null = null;
let answer: unknown = null;

beforeEach(() => {
  calls = [];
  refuse = null;
  answer = null;
  useInboxStore.getState()._setDispatch(async (action: string, args: unknown[]) => {
    calls.push({ action, args });
    if (refuse) await new Promise<void>((_, reject) => refuse!(() => reject(new Error("Uncaught Error: no"))));
    return answer;
  }, { owner });
});
afterEach(() => useInboxStore.getState()._clearDispatch(owner));

async function mount(on: boolean | undefined) {
  useInboxStore.setState({ currentUser: { _id: "users_me", ...(on ? { hide_email: true } : {}) } as any, pending: {} });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<HideEmailRow />));
  const sw = () => container.querySelector(`[role="switch"][aria-label="${LABEL}"]`) as HTMLButtonElement;
  const stored = () => (useInboxStore.getState().currentUser as any).hide_email;
  return { container, sw, stored, click: () => act(async () => { sw().click(); }), unmount: () => act(() => root.unmount()) };
}

const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); });

describe("HideEmailRow", () => {
  test("off when the field is absent, with the one line about team admins", async () => {
    const m = await mount(undefined);
    expect(m.sw().getAttribute("aria-checked")).toBe("false");
    expect(m.container.textContent).toContain(LABEL);
    expect(m.container.textContent).toContain("Team admins still see it on the team page. Text written before stays as it was, except task comments, project updates and plan notes.");
    await m.unmount();
  });

  test("on when the field is true", async () => {
    const m = await mount(true);
    expect(m.sw().getAttribute("aria-checked")).toBe("true");
    await m.unmount();
  });

  test("a press paints at once and writes true through dispatch", async () => {
    const m = await mount(undefined);
    await m.click();
    expect(m.stored()).toBe(true);
    expect(m.sw().getAttribute("aria-checked")).toBe("true");
    expect(calls).toEqual([{ action: "setHideEmail", args: [true] }]);
    await m.unmount();
  });

  test("a press back writes false and removes the field", async () => {
    const m = await mount(true);
    await m.click();
    expect(m.stored()).toBeUndefined();
    expect(m.sw().getAttribute("aria-checked")).toBe("false");
    expect(calls).toEqual([{ action: "setHideEmail", args: [false] }]);
    await m.unmount();
  });

  test("a refused write puts the switch back", async () => {
    let refuseNow!: () => void;
    refuse = (fail) => { refuseNow = fail; };
    const m = await mount(undefined);
    await m.click();
    expect(m.sw().getAttribute("aria-checked")).toBe("true");
    await act(async () => { refuseNow(); });
    await settle();
    expect(m.stored()).toBeUndefined();
    expect(m.sw().getAttribute("aria-checked")).toBe("false");
    await m.unmount();
  });

  const line = (m: { container: HTMLElement }) => m.container.querySelector('[role="status"]')?.textContent ?? null;

  test("turning it on says the name changed, with the new name", async () => {
    answer = { name: "Teammate", name_changed: true };
    const m = await mount(undefined);
    expect(line(m)).toBeNull();
    await m.click();
    await settle();
    expect(line(m)).toBe("Your name is now Teammate, because the old one was part of your address");
    await m.unmount();
  });

  test("turning it off says the name is back", async () => {
    answer = { name: "mia", name_changed: true };
    const m = await mount(true);
    await m.click();
    await settle();
    expect(line(m)).toBe("Your name is mia again");
    await m.unmount();
  });

  test("no line when the name did not change", async () => {
    answer = { name: "Mia", name_changed: false };
    const m = await mount(undefined);
    await m.click();
    await settle();
    expect(line(m)).toBeNull();
    await m.unmount();
  });

  test("the line goes at the next press and a refused press shows none", async () => {
    answer = { name: "Teammate", name_changed: true };
    const m = await mount(undefined);
    await m.click();
    await settle();
    expect(line(m)).not.toBeNull();
    answer = { name: "Teammate", name_changed: false };
    await m.click();
    await settle();
    expect(line(m)).toBeNull();
    await m.unmount();
  });

  test("a write that is refused shows no line", async () => {
    let refuseNow!: () => void;
    refuse = (fail) => { refuseNow = fail; };
    answer = { name: "Teammate", name_changed: true };
    const m = await mount(undefined);
    await m.click();
    await act(async () => { refuseNow(); });
    await settle();
    expect(line(m)).toBeNull();
    await m.unmount();
  });

  test("two quick presses: the first one's answer, arriving after the second press, says nothing", async () => {
    const gates: ((v: unknown) => void)[] = [];
    useInboxStore.getState()._setDispatch(() => new Promise((r) => gates.push(r)), { owner });
    const m = await mount(undefined);
    await m.click();
    await m.click();
    await settle();
    await act(async () => { gates[0]({ name: "Teammate", name_changed: true }); });
    await settle();
    expect(line(m)).toBeNull();
    if (gates[1]) await act(async () => { gates[1]({ name: "mia", name_changed: true }); });
    await settle();
    expect(line(m)).toBe("Your name is mia again");
    await m.unmount();
  });
});
