import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

mock.module("sonner", () => ({
  toast: Object.assign(() => 1, { error: () => 1, info: () => 1, success: () => 1, warning: () => 1, dismiss: () => {}, loading: () => 1, custom: () => 1, promise: (p: any) => p }),
  Toaster: () => null,
}));
import * as navigation from "next/navigation";
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
}));
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { ThemeContext } from "../ThemeProvider";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// Ship it in the New session popup (Ctrl+N, the desktop's global shortcut):
// Enter starts the request fire and forget with the folder picked in the
// popup. Closing the popup prunes its stub, so the start must have read the
// stub's picks before the popup goes; it used to close first, and the server
// refused the start with "Pick the project the change goes into".

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const PICKED = "/Users/me/src/outreach";
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const flush = async (ms = 20) => { await act(async () => { await tick(ms); }); };

function fakeConvex() {
  const client = offlineConvexClient("https://happy-otter-123.convex.cloud");
  (client as any).sync?.webSocketManager?.terminate?.();
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

function typeInto(el: HTMLTextAreaElement, value: string) {
  // Through the element's own setter, which React's value tracker watches, as
  // typing does: a value it never saw would read as another edit on the Enter.
  el.value = value;
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  (el as any)[propsKey!]?.onChange?.({ target: el, currentTarget: el, nativeEvent: new w.Event("input") });
}

test("Enter with Ship it on starts the request in the folder picked in the popup, then closes it", async () => {
  const st0 = useInboxStore.getState();
  useInboxStore.setState({
    currentUser: { _id: "user_ship", name: "Tester" } as any,
    recentProjects: [{ path: PICKED }] as any,
    clientState: { ...st0.clientState, ui: { ...st0.clientState.ui, modern_style: true } } as any,
    sessions: {}, conversations: {}, drafts: {}, pendingMessages: {}, pendingSessionCreates: {}, composes: [],
  } as any);
  const creates: any[] = [];
  useInboxStore.setState({ createSession: async (opts: any) => { creates.push(opts); return "jx7000000000000000000000shipit01"; } } as any);

  const { ComposeView } = await import("../ComposeView");
  // The in-app host: closing takes the popup off screen, which unmounts it.
  function Host() {
    const [open, setOpen] = useState(true);
    return open ? <ComposeView onClose={() => setOpen(false)} /> : null;
  }
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} }}>
      <ConvexProvider client={fakeConvex()}><Host /></ConvexProvider>
    </ThemeContext.Provider>,
  ));
  await flush(50);

  const stubId = Object.keys(useInboxStore.getState().sessions)[0]!;
  expect(stubId).toBeTruthy();
  // The person picks the folder and turns Ship it on.
  await act(() => {
    useInboxStore.getState().updateSessionProject(stubId, PICKED);
    useInboxStore.getState().setStubFireAndForget(stubId, true);
  });
  await flush(20);

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(() => { typeInto(textarea, "fix the flaky deploy check"); });
  await act(() => { textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await flush(50);

  expect(creates).toHaveLength(1);
  expect(creates[0]).toMatchObject({ project_path: PICKED, git_root: PICKED, fire_and_forget: true, first_message: "fix the flaky deploy check" });
  // The popup closed, and its blank stub went with it.
  expect(container.querySelector("textarea")).toBeNull();
  expect(useInboxStore.getState().sessions[stubId]).toBeUndefined();

  await act(() => root.unmount());
  container.remove();
}, 60_000);
