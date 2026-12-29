import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

// The preload loads react-dom before this DOM exists, so React still takes its
// old-IE path and watches the focused field with these, which jsdom lacks.
w.HTMLElement.prototype.attachEvent = () => {};
w.HTMLElement.prototype.detachEvent = () => {};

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
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// The real composer, opened under the inbox filter: with one project included
// it starts there, over the saved default; a folder the opener names still wins.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function fakeConvex() {
  const client = offlineConvexClient("https://happy-otter-123.convex.cloud");
  (client as any).sync?.webSocketManager?.terminate?.();
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

test("the composer opens on the one filtered project, not on a guess", async () => {
  const st = () => useInboxStore.getState() as any;
  useInboxStore.setState({
    currentUser: { _id: "user_filter_test", name: "Tester" }, drafts: {}, sessions: {}, conversations: {}, composes: [],
    machineRoster: [{ device_id: "mac", label: "Mac", platform: "darwin", online: true, local_project_roots: ["/Users/me/src/app", "/Users/me/src/saved", "/Users/me/src/site"] }],
    projects: { p1: { _id: "p1", title: "App", project_path: "/Users/me/src/app" }, p2: { _id: "p2", title: "Site", project_path: "/Users/me/src/site" } },
    clientState: { ...st().clientState, ui: { ...st().clientState.ui, default_project: "/Users/me/src/saved" } },
  } as any);
  st()._setDispatch(async () => undefined);
  const { loadComposeView } = await import("../../lib/composeViewLoader");
  await loadComposeView();
  const { ComposeHost } = await import("../ComposeHost");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={fakeConvex()}><ComposeHost /></ConvexProvider>));
  const openedOn = async (context?: { projectPath: string }) => {
    await act(() => { st().openCompose(undefined, context); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const { id, stubId } = st().composes.at(-1);
    const path = st().sessions[stubId].project_path;
    await act(() => { st().closeCompose(id); });
    return path;
  };

  try {
    expect(await openedOn()).toBe("/Users/me/src/saved");
    st().setActiveProjectFilter("pj:p1", null);
    expect(await openedOn()).toBe("/Users/me/src/app");
    expect(await openedOn({ projectPath: "/Users/me/src/site" })).toBe("/Users/me/src/site");
    st().toggleProjectFilterTerm("pj:p2", null, false);
    expect(await openedOn()).toBe("/Users/me/src/saved");
    st().setActiveProjectFilter("pj:p1", null, true);
    expect(await openedOn()).toBe("/Users/me/src/saved");
  } finally {
    st().setActiveProjectFilter(null, null);
    await act(() => root.unmount());
    container.remove();
  }
}, 60_000);
