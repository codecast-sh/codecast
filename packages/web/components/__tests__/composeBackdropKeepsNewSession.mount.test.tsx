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
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const { loadComposeView } = await import("../../lib/composeViewLoader");
await loadComposeView();
const { ComposeHost } = await import("../ComposeHost");
const { NewSessionButton } = await import("../inbox/NewSessionButton");

// ct-106876, replay rp-37209: the person pressed New session while a
// teammate's session was open, and one click outside the box 0.9s later, with
// nothing typed, closed it without a word. They were left in the teammate's
// composer ("Message Cam's session…") and never started their own session.
// Pressing New session must leave the person in a new-session box of their own.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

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

test("a click outside the box just after New session leaves the person's own new-session box open", async () => {
  useInboxStore.setState({ currentUser: { _id: "user_backdrop_test", name: "Tester" } as any, drafts: {}, sessions: {}, conversations: {}, composes: [] } as any);
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);

  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(
    <ConvexProvider client={fakeConvex()}>
      <NewSessionButton variant="row" />
      <ComposeHost />
    </ConvexProvider>,
  ));

  const newSessionBox = () => container.querySelector('[role="dialog"][aria-label="New session"]');
  const button = container.querySelector('[data-new-session="row"]') as HTMLButtonElement;
  expect(button).toBeTruthy();
  await act(() => { button.click(); });
  await flush(900);
  expect(newSessionBox()).toBeTruthy();

  // The replay's next event: one click on the area around the box.
  const backdrop = container.querySelector(".fixed.inset-0") as HTMLElement;
  expect(backdrop).toBeTruthy();
  await act(() => { backdrop.click(); });
  await flush(50);

  expect(newSessionBox()).toBeTruthy();
  // It stepped down to the dock at the bottom, still the person's own box.
  expect((useInboxStore.getState() as any).composes.map((c: any) => c.mode)).toEqual(["dock"]);
  expect(container.querySelector(".fixed.inset-0")).toBeNull();
  await act(() => root.unmount());
}, { timeout: 30_000 });
