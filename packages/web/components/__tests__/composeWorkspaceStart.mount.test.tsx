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
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { startComposeContext, stubStart } from "../../lib/sessionStarts";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// A workspace start (the rail's one-press button) opens the real composer on
// everything the start names: the folder and agent ride the stub's create,
// and the machine, model and effort are stamped on the stub the composer
// just made, so its pickers open on them and the create sends them.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const flush = async (ms = 20) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

function fakeConvex() {
  const client = offlineConvexClient("https://happy-otter-123.convex.cloud");
  (client as any).sync?.webSocketManager?.terminate?.();
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

test("a saved start opens the composer on its folder, machine, agent, model and effort, chosen by name", async () => {
  useInboxStore.setState({ currentUser: { _id: "user_start_test", name: "Tester" } as any, drafts: {}, sessions: {}, conversations: {}, composes: [] } as any);
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  const { loadComposeView } = await import("../../lib/composeViewLoader");
  await loadComposeView();
  const { ComposeHost } = await import("../ComposeHost");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={fakeConvex()}><ComposeHost /></ConvexProvider>));
  const start = { project: "/Users/me/src/codecast", device: "studio", agent: "codex", model: "gpt-5", effort: "high" };
  await act(() => { useInboxStore.getState().openCompose(undefined, startComposeContext(start)); });
  await flush(50);

  const stubId = (useInboxStore.getState() as any).composes[0].stubId as string;
  const row = useInboxStore.getState().sessions[stubId] as any;
  expect(row).toMatchObject({
    project_path: start.project, agent_type: start.agent, model: start.model, effort: start.effort,
    picked_device_id: start.device, target_device_id: start.device,
  });
  // Opened on a start by name: a guess from the prompt leaves it alone.
  expect(stubStart(row)._start_picked).toBe(true);
  expect(stubStart(useInboxStore.getState().conversations[stubId])._start_picked).toBe(true);

  await act(() => root.unmount());
  container.remove();
}, 60_000);
