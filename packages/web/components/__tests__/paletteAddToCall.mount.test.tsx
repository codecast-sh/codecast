import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-117638: "buzz the whole team" rings everyone, and for the 45 seconds a
// ring lasts the call's Add list left out every one of them, so it offered
// nobody to add. A ringing teammate stays on the list, marked, and the mark
// goes when the ring does, with the list still open.
// Run: bun test components/__tests__/paletteAddToCall.mount.test.tsx

const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQueries: () => ({}),
  useQuery: () => undefined,
  useMutation: () => async () => {},
  useAction: () => async () => {},
  useConvex: () => ({ query: async () => null, mutation: async () => {}, action: async () => null }),
}));
w.HTMLElement.prototype.scrollIntoView = () => {};
// react-dom took its no-input-event path (it loaded in the preload, before a DOM), which calls these on focus.
w.HTMLElement.prototype.attachEvent = () => {};
w.HTMLElement.prototype.detachEvent = () => {};

const { useInboxStore } = await import("../../store/inboxStore");
const { stampRoster } = await import("../../lib/activeTeam");
const { openFeedTargetPicker } = await import("../calls/useCallFeed");
const { ShortcutProvider } = await import("../../shortcuts");
const { CommandPalette } = await import("../CommandPalette");

afterAll(() => {
  mock.module("convex/react", () => realConvexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const TEAM = "team-1";
const ROOM = "channel:core";
const ring = (id: string, status: string) => ({ _id: `inv-${id}`, room_key: ROOM, to_user: id, to_name: id, status, created_at: 1 });

test("a teammate still being rung is on the call's Add list as ringing, until the ring ends", async () => {
  const picked: string[] = [];
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    clientState: { ui: { active_team_id: TEAM } },
    teamMembers: stampRoster([{ _id: "u-me", name: "Me" }, { _id: "u-ann", name: "Ann Lee" }, { _id: "u-bo", name: "Bo Park" }], TEAM),
    myCalls: { incoming: [], outgoing: [ring("u-ann", "ringing"), ring("u-bo", "ringing")], membership: null },
  } as any);
  openFeedTargetPicker({ title: "Add to the call", gesture: "feed", who: { roomKey: ROOM, exclude: [], onPerson: (id) => picked.push(id) }, onPick: () => {} });
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter><ShortcutProvider><CommandPalette /></ShortcutProvider></MemoryRouter>);
  });
  const people = () => [...container.querySelectorAll<HTMLElement>('[data-value*="|||person:"]')];
  expect(people().map((r) => r.textContent)).toEqual([expect.stringMatching(/Ann Lee.*Ringing/), expect.stringMatching(/Bo Park.*Ringing/)] as any);

  // Ann's ring runs out while the list is open.
  await act(async () => {
    useInboxStore.getState().syncTable("myCalls", { incoming: [], outgoing: [ring("u-ann", "expired"), ring("u-bo", "ringing")], membership: null });
  });
  expect(people()[0].textContent).not.toContain("Ringing");
  expect(people()[1].textContent).toContain("Ringing");

  await act(async () => people()[0].click());
  expect(picked).toEqual(["u-ann"]);
  await act(async () => root.unmount());
});
