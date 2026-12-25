// The profile form over the real store and its dispatch: what a refused save, a rewrite by the server and a queued save leave in it.
// Run: cd packages/web && bun test --isolate hooks/useProfileForm.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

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

const { useProfileForm } = await import("./useProfileForm");
const { useInboxStore } = await import("../store/inboxStore");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const owner = {};
let calls: unknown[][] = [];
let gate: Promise<void> | null = null;

beforeEach(() => {
  calls = [];
  gate = null;
  useInboxStore.getState()._setDispatch(async (_action: string, args: unknown[]) => {
    calls.push(args);
    await gate;
    return null;
  }, { owner });
});
afterEach(() => useInboxStore.getState()._clearDispatch(owner));

const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); });
/** What the server's copy of the row says next. */
const server = (patch: Record<string, unknown>) =>
  act(async () => useInboxStore.setState((s: any) => ({ currentUser: { ...s.currentUser, ...patch }, pending: {} })));

async function mount() {
  useInboxStore.setState({ currentUser: { _id: "users_me", name: "Mia", bio: "old bio" } as any, pending: {} });
  let api!: ReturnType<typeof useProfileForm>;
  function Probe() {
    api = useProfileForm(useInboxStore((s) => s.currentUser));
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(() => root.render(<Probe />));
  return {
    form: () => api.form,
    dirty: () => api.dirty,
    type: (key: "name" | "bio", value: string) => act(async () => api.set(key)(value)),
    save: () => act(async () => api.save()),
    unmount: () => act(() => root.unmount()),
  };
}

function refusable() {
  let refuse!: () => void;
  gate = new Promise((_, reject) => { refuse = () => reject(new Error("Uncaught Error: no")); });
  return refuse;
}

describe("useProfileForm", () => {
  test("a refused save keeps the typed text and leaves it unsaved", async () => {
    const refuse = refusable();
    const m = await mount();
    await m.type("bio", "b2");
    await m.save();
    expect(calls).toEqual([[{ bio: "b2" }]]);
    expect(m.dirty()).toBe(false);
    await act(async () => refuse());
    await settle();
    expect((useInboxStore.getState().currentUser as any).bio).toBe("old bio");
    expect(m.form().bio).toBe("b2");
    expect(m.dirty()).toBe(true);
    await m.unmount();
  });

  test("words typed while the refused save was on its way win over it", async () => {
    const refuse = refusable();
    const m = await mount();
    await m.type("bio", "b2");
    await m.save();
    await m.type("bio", "b3");
    await act(async () => refuse());
    await settle();
    expect(m.form().bio).toBe("b3");
    await m.unmount();
  });

  test("a refused save also gives back words that were typed away and back while it was on its way", async () => {
    const refuse = refusable();
    const m = await mount();
    await m.type("bio", "b2");
    await m.save();
    await m.type("bio", "b");
    await m.type("bio", "b2");
    await act(async () => refuse());
    await settle();
    expect(m.form().bio).toBe("b2");
    expect(m.dirty()).toBe(true);
    await m.unmount();
  });

  test("a saved field follows the row again: a name the server rewrites later shows, and nothing is unsaved", async () => {
    const m = await mount();
    await m.type("name", "mia.cole");
    await m.save();
    await settle();
    expect(m.dirty()).toBe(false);
    await server({ name: "Teammate" });
    expect(m.form().name).toBe("Teammate");
    expect(m.dirty()).toBe(false);
    await m.unmount();
  });

  test("an untouched name follows the row under an open form, and an edited field stays as typed", async () => {
    const m = await mount();
    await m.type("bio", "new bio");
    await server({ name: "Teammate", bio: "from the phone" });
    expect(m.form()).toMatchObject({ name: "Teammate", bio: "new bio" });
    await m.save();
    expect(calls).toEqual([[{ bio: "new bio" }]]);
    await m.unmount();
  });

  test("a field edited back to what the row says is no edit, and follows the row from there", async () => {
    const m = await mount();
    await m.type("name", "Mia R");
    expect(m.dirty()).toBe(true);
    await m.type("name", "Mia");
    expect(m.dirty()).toBe(false);
    await server({ name: "Teammate" });
    expect(m.form().name).toBe("Teammate");
    await m.unmount();
  });
});
