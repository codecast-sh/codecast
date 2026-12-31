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

const realCallManager = { ...(await import("../../lib/calls/callManager")) };
const rung: Array<[string, string[]]> = [];
mock.module("../../lib/calls/callManager", () => ({ ...realCallManager, ringInto: async (room: string, ids: string[]) => void rung.push([room, ids]) }));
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
const { useAddToCall } = await import("../calls/useCallFeed");
const { ShortcutProvider } = await import("../../shortcuts");
const { CommandPalette } = await import("../CommandPalette");

afterAll(() => {
  mock.module("convex/react", () => realConvexReact);
  mock.module("../../lib/calls/callManager", () => realCallManager);
  closeDomWindow(dom);
  restoreGlobals();
});

const TEAM = "team-1";
const ROOM = "channel:core";
const ring = (id: string, status: string) => ({ _id: `inv-${id}`, room_key: ROOM, to_user: id, to_name: id, status, created_at: 1 });

function AddButton() {
  const { open } = useAddToCall({ roomKey: ROOM, liveTranscriptId: null, routes: [], teamId: TEAM });
  return <button id="add" onClick={open} />;
}

test("a teammate still being rung is on the call's Add list as ringing, until the ring ends", async () => {
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    clientState: { ui: { active_team_id: TEAM } },
    teamMembers: stampRoster([{ _id: "u-me", name: "Me" }, { _id: "u-ann", name: "Ann Lee" }, { _id: "u-bo", name: "Bo Park" }], TEAM),
    myCalls: { incoming: [], outgoing: [ring("u-ann", "ringing"), ring("u-bo", "ringing")], membership: null },
  } as any);
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter><ShortcutProvider><AddButton /><CommandPalette /></ShortcutProvider></MemoryRouter>);
  });
  await act(async () => container.querySelector<HTMLButtonElement>("#add")!.click());
  const people = () => [...container.querySelectorAll<HTMLElement>('[data-value*="|||person:"]')];
  expect(people().map((r) => r.textContent)).toEqual([expect.stringMatching(/Ann Lee.*Ringing/), expect.stringMatching(/Bo Park.*Ringing/)] as any);

  // Ann's ring runs out while the list is open.
  await act(async () => {
    useInboxStore.getState().syncTable("myCalls", { incoming: [], outgoing: [ring("u-ann", "expired"), ring("u-bo", "ringing")], membership: null });
  });
  // The store tells its readers a beat after a sync.
  for (let i = 0; i < 40 && people()[0].textContent!.includes("Ringing"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  expect(people()[0].textContent).not.toContain("Ringing");
  expect(people()[1].textContent).toContain("Ringing");

  await act(async () => people()[0].click());
  expect(rung).toEqual([[ROOM, ["u-ann"]]]);

  // Bo answers while the list is open: in the call now, so no longer someone to add.
  await act(async () => container.querySelector<HTMLButtonElement>("#add")!.click());
  expect(people().length).toBe(2);
  await act(async () => {
    useInboxStore.getState().syncTable("myCalls", { incoming: [], outgoing: [ring("u-bo", "accepted")], membership: null });
    useInboxStore.getState().syncTable("callOccupancy", { [ROOM]: [{ user_id: "u-bo" }] });
  });
  for (let i = 0; i < 40 && people().length > 1; i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  expect(people().map((r) => r.textContent)).toEqual([expect.stringMatching(/Ann Lee$/)] as any);
  await act(async () => root.unmount());
});
