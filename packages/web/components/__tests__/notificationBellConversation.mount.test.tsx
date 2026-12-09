// The bell's line about new agent messages opens the conversation at its own
// address, /conversation/<id>, the URL notificationHref gives the same row's
// "open in new tab" (ct-108037). Routing it to /inbox with requestNavigate
// moved the address off the conversation the person was reading, so a reload
// or a shared link lost their place.
// Run: bun test components/__tests__/notificationBellConversation.mount.test.tsx
import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import * as navigation from "next/navigation";

const pushed: string[] = [];
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: (p: string) => { pushed.push(p); }, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/conversation/jd7conv000000000000000000000000",
  useSearchParams: () => new URLSearchParams(),
}));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { notificationHref } from "../../lib/notificationTypes";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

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

test("clicking a session-activity line in the bell opens /conversation/<id>, not /inbox", async () => {
  const CONV = "jd7conv000000000000000000000000";
  const row = {
    _id: "notif_activity_1", type: "session_activity", conversation_id: CONV, read: false, created_at: Date.now() - 1_000,
    message: "10 new messages: Thanks, that clears it up.",
  };
  useInboxStore.setState({ currentUser: { _id: "user_bell_test", name: "Tester" } as any } as any);
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  await act(async () => { useInboxStore.getState().syncTable("notifications" as any, [row] as any); });

  const { NotificationBell } = await import("../NotificationBell");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={fakeConvex()}><NotificationBell /></ConvexProvider>));

  const bell = container.querySelector('button[aria-label="Notifications"]') as HTMLButtonElement;
  expect(bell).toBeTruthy();
  await act(async () => { bell.click(); });
  const line = [...container.querySelectorAll("button, [role=button], a")].find((el) => el.textContent?.includes("Thanks, that clears it up")) as HTMLElement | undefined;
  expect(line).toBeTruthy();
  await act(async () => { line!.click(); });

  expect(pushed).toEqual([notificationHref(row)]);
  expect(pushed).toEqual([`/conversation/${CONV}`]);

  await act(() => root.unmount());
  container.remove();
}, 60_000);
