import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

mock.module("sonner", () => ({
  toast: Object.assign(() => 1, { error: () => 1, info: () => 1, success: () => 1, warning: () => 1, dismiss: () => {}, loading: () => 1, custom: () => 1, promise: (p: any) => p }),
  Toaster: () => null,
}));
import * as navigation from "next/navigation";
const pushes: string[] = [];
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
import { resolveRecentVisits } from "../../lib/recentVisits";
import { ThemeContext } from "../ThemeProvider";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// Enter in the New session composer starts the session and leaves you where
// you were. The session still joins recents, right under the place on screen:
// first under its stub, then under the server id once the create lands.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CC = "/Users/me/src/codecast";
const REAL_ID = "jx7000000000000000000000recents1"; // 32 chars => isConvexId
const OLDER = "jx7000000000000000000000olderses";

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

test("a session started from the composer without opening it joins recents under the place on screen", async () => {
  expect(REAL_ID).toHaveLength(32);
  const st0 = useInboxStore.getState();
  useInboxStore.setState({
    currentUser: { _id: "user_recents", name: "Tester" } as any,
    recentProjects: [{ path: CC }] as any,
    clientState: { ...st0.clientState, ui: { ...st0.clientState.ui, modern_style: true } } as any,
    sessions: { [OLDER]: { _id: OLDER, session_id: OLDER, title: "Older work", updated_at: 1, agent_type: "claude_code", message_count: 3 } },
    conversations: {}, drafts: {}, pendingMessages: {}, pendingSessionCreates: {}, composes: [],
    recentVisits: [{ kind: "session", key: OLDER, ts: 1 }],
  } as any);
  let landCreate!: () => void;
  const created = new Promise<void>((r) => { landCreate = r; });
  (useInboxStore.getState() as any)._setDispatch(async (action: string) => {
    if (action === "createSession") { await created; return REAL_ID; }
    return undefined;
  });
  const { ComposeView } = await import("../ComposeView");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  let closed = false;
  // An onClose host: the in-app New session modal.
  await act(() => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} }}>
      <ConvexProvider client={fakeConvex()}><ComposeView onClose={() => { closed = true; }} /></ConvexProvider>
    </ThemeContext.Provider>,
  ));
  await flush(50);

  const stubId = Object.keys(useInboxStore.getState().sessions).find((id) => id !== OLDER)!;
  expect(stubId).toBeTruthy();
  // Opening the composer is not a visit.
  expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([OLDER]);

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(() => { typeInto(textarea, "fix the flaky deploy check"); });
  await act(() => { textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await flush(50);

  // Sent and dismissed without opening it: you stay where you were...
  expect(closed).toBe(true);
  expect(pushes).toEqual([]);
  // ...so the head of recents is still the place on screen (the row the
  // panel marks current), and the new session sits under it, the first stop
  // of Ctrl+Tab, while its create is in flight.
  expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([OLDER, stubId]);
  expect(resolveRecentVisits(useInboxStore.getState(), 10).map((r) => r.sessionId)).toEqual([OLDER, stubId]);

  // The create lands: the visit follows the session to its server id.
  landCreate();
  expect(await flushUntil(() => !!useInboxStore.getState().sessions[REAL_ID])).toBe(true);
  expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([OLDER, REAL_ID]);
  expect(resolveRecentVisits(useInboxStore.getState(), 10).map((r) => r.sessionId)).toEqual([OLDER, REAL_ID]);
  expect(pushes).toEqual([]);

  await act(() => root.unmount());
  container.remove();
}, 60_000);
