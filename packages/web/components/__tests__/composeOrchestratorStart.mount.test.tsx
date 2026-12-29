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
  usePathname: () => "/priorities",
  useSearchParams: () => new URLSearchParams(),
}));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { openOrchestratorStart } from "../../lib/openPrioritySession";
import { folderPickUnblocks } from "../../lib/stubNeedsFolder";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// Start orchestrator (a priority's goal line and page) opens the real composer
// with none of the pickers, since the server fixes what they choose, and sends
// nothing: opening creates no session. Its create carries the priority and
// `orchestrator`, which is what makes the server's one start the orchestrator.

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

function fakeConvex() {
  const client = offlineConvexClient("https://happy-otter-123.convex.cloud");
  (client as any).sync?.webSocketManager?.terminate?.();
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

test("the composer names the priority, offers no pickers, creates nothing until sent, and its create asks for the orchestrator", async () => {
  useInboxStore.setState({
    currentUser: { _id: "user_orch", name: "Tester" } as any, drafts: {}, sessions: {}, conversations: {}, composes: [], recentProjects: [], machineRoster: [],
    priorities: { p7: { _id: "p7", short_id: "pri-7", title: "Launch the beta", workspace: "team:t1" } },
    orgTree: { roles: [{ _id: "r1", handle: "growth", title: "Growth lead", status: "active", areas: [], reports_to: { kind: "user", user_id: "user_orch" }, standing: { conversation_id: "conv_growth" } }], anchors: [], members: [], workspace: { kind: "user", id: "user_orch" } }, orgScope: "user:user_orch",
  } as any);
  const sent: any[] = [];
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { sent.push([action, args]); return undefined; });
  const { loadComposeView } = await import("../../lib/composeViewLoader");
  await loadComposeView();
  const { ComposeHost } = await import("../ComposeHost");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={fakeConvex()}><ComposeHost /></ConvexProvider>));
  await act(() => { openOrchestratorStart({ short_id: "pri-7" }); });
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });

  const intro = w.document.querySelector("[data-orchestrator-intro]")!;
  expect(intro.textContent).toContain("Orchestrator for Launch the beta");
  expect(w.document.querySelector("[data-new-session-sharing], [data-start-link-notice]")).toBeNull();
  const creates = () => sent.filter(([action]) => action === "createSession");
  expect(creates()).toEqual([]);

  const stubId = (useInboxStore.getState() as any).composes[0].stubId as string;
  // No folder anywhere, and Send is not held for one: it runs in none.
  expect(folderPickUnblocks(useInboxStore.getState() as any, stubId)).toBe(false);
  // No recipient to pick (⌥R): a role would take the first message and no orchestrator would start.
  await act(async () => { w.dispatchEvent(new w.KeyboardEvent("keydown", { code: "KeyR", key: "®", altKey: true, bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 20)); });
  expect(w.document.querySelector(`[aria-label="Send to a role"]`)).toBeNull();
  // Enter in the empty box starts nothing and leaves the composer open.
  const enter = async () => {
    const box = w.document.querySelector("textarea")!;
    await act(async () => { box.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 20)); });
  };
  await enter();
  expect(creates()).toEqual([]);
  expect(useInboxStore.getState().composes).toHaveLength(1);
  await act(async () => { void useInboxStore.getState().createSessionFromStub(stubId).catch(() => {}); await new Promise((r) => setTimeout(r, 20)); });
  expect(creates()).toHaveLength(1);
  expect(creates()[0][1][0]).toMatchObject({ session_id: stubId, agent_type: "claude_code", model: "opus", priority: "pri-7", orchestrator: true });

  await act(() => root.unmount());
  container.remove();
}, 60_000);
