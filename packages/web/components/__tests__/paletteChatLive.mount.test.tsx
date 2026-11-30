import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-103791: the chat picker's rooms and people follow the store while it is
// open. A teammate who reaches the store after the picker opened (a workspace
// switch's roster landing a moment late) appears without closing and
// reopening it.
// Run: bun test components/__tests__/paletteChatLive.mount.test.tsx

const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({
  ...realNav,
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, prefetch: () => {} }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

w.HTMLElement.prototype.scrollIntoView = () => {};

const { useInboxStore } = await import("../../store/inboxStore");
const { TeamFeatureOverride } = await import("../../lib/teamFeatures");
const { CommandPalette } = await import("../CommandPalette");

const client = offlineConvexClient("https://example.convex.cloud");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const me = { _id: "u-me", name: "Me", roster_team: "t1" };
const ann = { _id: "u-ann", name: "Ann Arbor", roster_team: "t1" };
const bea = { _id: "u-bea", name: "Bea Bristol", roster_team: "t1" };

test("a teammate who reaches the store while the chat picker is open appears in it", async () => {
  const s = useInboxStore.getState() as any;
  useInboxStore.setState({
    currentUser: me,
    teamMembers: [me, ann],
    clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}), active_team_id: "t1" } },
    palette: { open: true, targets: [], targetType: null, initialMode: "root", pick: { title: "Send to", kinds: ["channel"], onPick: () => {} } },
  } as any);

  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={client}>
        <TeamFeatureOverride.Provider value={{ chat: true }}>
          <CommandPalette />
        </TeamFeatureOverride.Provider>
      </ConvexProvider>,
    );
  });
  const text = () => w.document.body.textContent ?? "";
  // The picker is up and lists the teammate the store already held.
  expect(text()).toContain("Ann Arbor");
  expect(text()).not.toContain("Bea Bristol");

  // The roster grows while the picker stays open.
  await act(async () => {
    useInboxStore.setState({ teamMembers: [me, ann, bea] } as any);
  });
  expect(text()).toContain("Bea Bristol");

  await act(async () => { root.unmount(); });
  container.remove();
});
