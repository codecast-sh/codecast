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
  usePathname: () => "/palette",
  useSearchParams: () => new URLSearchParams(),
}));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { composeDraftContent } from "../../store/composeSlice";
import { stubStart } from "../../lib/sessionStarts";
import { shotFile } from "../../hooks/useComposeDrop";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// The desktop's screenshot shortcut opens the compose popup holding the
// region the person framed (lib/desktopComposeShot). The popup opens a fresh
// session with that picture attached, as a dropped image would be, and
// remembers which app was in front as a hint of the workspace it is about.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// A 1x1 PNG, as the shell hands it over.
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const flush = async (ms = 20) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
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

test("a framed screenshot opens a fresh session with the picture attached and the front app as its hint", async () => {
  // An older kept draft: a plain open of the popup would resume it.
  useInboxStore.setState({
    currentUser: { _id: "user_shot_test", name: "Tester" } as any,
    sessions: { kept: { _id: "kept", session_id: "kept", _hasDraft: true, message_count: 0, updated_at: 5, started_at: 5 } },
    conversations: {},
    drafts: { kept: { draft_message: "older words" } },
    pendingSessionCreates: {},
    composes: [],
  } as any);
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  const { ComposeView } = await import("../ComposeView");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={fakeConvex()}><ComposeView shot={{ image: PNG, app: "Littlebird" }} /></ConvexProvider>));
  await flush(50);

  const fresh = () => Object.keys(useInboxStore.getState().sessions).find((id) => id !== "kept");
  const stubId = fresh()!;
  expect(stubId).toBeTruthy();
  expect(stubStart(useInboxStore.getState().sessions[stubId])._start_hint).toBe("Littlebird");

  expect(await flushUntil(() => (composeDraftContent(useInboxStore.getState(), stubId)?.images.length ?? 0) === 1)).toBe(true);
  // Attached once, however many times the popup re-renders.
  await flush(200);
  expect(composeDraftContent(useInboxStore.getState(), stubId)?.images).toHaveLength(1);
  // The box holds the picture's own mark and none of the older draft's words.
  expect((container.querySelector("textarea") as HTMLTextAreaElement).value.trim()).toBe("[Image 1]");
  // The kept draft is untouched.
  expect(useInboxStore.getState().drafts.kept?.draft_message).toBe("older words");

  await act(() => root.unmount());
  container.remove();
}, 60_000);

test("without a screenshot the popup still resumes the kept draft", async () => {
  useInboxStore.setState({
    currentUser: { _id: "user_shot_test", name: "Tester" } as any,
    sessions: { kept: { _id: "kept", session_id: "kept", _hasDraft: true, message_count: 0, updated_at: 5, started_at: 5 } },
    conversations: {},
    drafts: { kept: { draft_message: "older words" } },
    pendingSessionCreates: {},
    composes: [],
  } as any);
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  const { ComposeView } = await import("../ComposeView");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={fakeConvex()}><ComposeView /></ConvexProvider>));
  await flush(50);
  expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("older words");
  await act(() => root.unmount());
  container.remove();
}, 60_000);

test("the shell's data URL becomes a PNG file; anything else becomes none", () => {
  const file = shotFile(PNG)!;
  expect(file.type).toBe("image/png");
  expect(file.name).toBe("screenshot.png");
  expect(file.size).toBe(70);
  expect(shotFile("https://example.com/a.png")).toBeNull();
  expect(shotFile("data:image/png;base64,***")).toBeNull();
});
