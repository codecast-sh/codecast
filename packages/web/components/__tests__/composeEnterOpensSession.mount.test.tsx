import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

mock.module("sonner", () => ({
  toast: Object.assign(() => 1, { error: () => 1, info: () => 1, success: () => 1, warning: () => 1, dismiss: () => {}, loading: () => 1, custom: () => 1, promise: (p: any) => p }),
  Toaster: () => null,
}));
const pushes: string[] = [];
import * as navigation from "next/navigation";
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: (href: string) => { pushes.push(href); }, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
}));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { ThemeContext } from "../ThemeProvider";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// ct-107543. New → Session in the app opens the centred compose window
// (useCreateKinds → openCompose → ComposeHost, which passes onClose). The
// person types the first message and presses Enter: the window closes and
// they should land on the session they just started, not have to find it in
// the sidebar.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CC = "/Users/me/src/codecast";
const REAL_ID = "jx7000000000000000000000enteropn"; // 32 chars => isConvexId

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const flush = async (ms = 20) => { await act(async () => { await tick(ms); }); };
const flushUntil = async (ready: () => boolean, budgetMs = 4_000) => {
  const deadline = Date.now() + budgetMs;
  while (!ready() && Date.now() < deadline) await flush(20);
  return ready();
};

function fakeConvex() {
  const client = offlineConvexClient("https://happy-otter-123.convex.cloud");
  (client as any).sync?.webSocketManager?.terminate?.();
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

function typeInto(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  (el as any)[propsKey!]?.onChange?.({ target: el, currentTarget: el, nativeEvent: new w.Event("input") });
}

test("New → Session, type, Enter: the app opens the new session", async () => {
  expect(REAL_ID).toHaveLength(32);
  const st0 = useInboxStore.getState();
  useInboxStore.setState({
    currentUser: { _id: "user_enter_open", name: "Tester" } as any,
    teams: [{ _id: "tCC", name: "Codecast" }] as any,
    recentProjects: [{ path: CC, team_id: "tCC" }] as any,
    machineRoster: [{ device_id: "studio", label: "Mac Studio", platform: "darwin", is_remote: false, online: true, last_seen: Date.now(), local_project_roots: [CC] }] as any,
    clientState: { ...st0.clientState, ui: { ...st0.clientState.ui, modern_style: true, modern_experimental: true } } as any,
    sessions: {}, conversations: {}, drafts: {}, pendingMessages: {}, pendingSessionCreates: {}, composes: [],
  } as any);
  (useInboxStore.getState() as any)._setDispatch(async (action: string) => {
    if (action === "createSession") return REAL_ID;
    return undefined;
  });

  // What the header's New → Session runs in the app (inAppCreateEnv.compose(false)).
  useInboxStore.getState().openCompose(undefined, undefined, { dock: false });
  const instance = useInboxStore.getState().composes[0] as any;
  expect(instance?.mode).toBe("modal");

  let closed = false;
  const { ComposeView } = await import("../ComposeView");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  // As ComposeHost mounts it: the instance, and an onClose that closes it.
  await act(() => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} }}>
      <ConvexProvider client={fakeConvex()}>
        <ComposeView instance={instance} onClose={() => { closed = true; useInboxStore.getState().closeCompose(instance.id); }} />
      </ConvexProvider>
    </ThemeContext.Provider>,
  ));
  await flush(50);

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();
  await act(() => { typeInto(textarea, "bbwi was removed from quant backtest universe"); });
  await flush(50);

  // Plain Enter, as the person pressed it.
  await act(() => { textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(await flushUntil(() => closed)).toBe(true);
  expect(await flushUntil(() => !!useInboxStore.getState().sessions[REAL_ID] || pushes.length > 0)).toBe(true);
  await flushUntil(() => pushes.length > 0, 2_000);

  // The window closed and the app moved onto the session just started.
  expect(pushes).toContain(`/conversation/${REAL_ID}`);

  await act(() => root.unmount());
  container.remove();
}, 60_000);
