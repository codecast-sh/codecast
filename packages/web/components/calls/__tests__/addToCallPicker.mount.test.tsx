// ct-102705: the add-to-call picker was opened five times during a live call,
// right after a teammate left, and closed each time with nobody added. Mounts
// the call's real Add button beside the real command palette and reads the
// People group the person sees:
//   1. A teammate who leaves while the picker is open is offered to ring back:
//      the list reads the room as it is now, not as it was at the open.
//   2. A teammate the roster still counts as in the call stays in the list,
//      marked, rather than vanishing: a missing name is what sends a person
//      back into the picker again and again.
//
// Every module mocked here is spread from the real one and put back in
// afterAll (see roomThread.test.tsx for why).
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const realCallManager = { ...(await import("../../../lib/calls/callManager")) };
const rung: Array<[string, string[]]> = [];
mock.module("../../../lib/calls/callManager", () => ({
  ...realCallManager,
  getRoom: () => null,
  ringInto: async (room: string, ids: string[]) => void rung.push([room, ids]),
}));
const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQueries: () => ({}),
  useQuery: () => undefined,
  useMutation: () => async () => {},
  useConvex: () => ({ mutation: async () => {}, query: async () => undefined }),
}));
const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({
  ...realNav,
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, prefetch: () => {} }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
(dom.window as any).ResizeObserver = TestResizeObserver;
dom.window.HTMLElement.prototype.scrollIntoView = function () {};
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: TestResizeObserver,
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { AddPeopleButton } = await import("../AddPeople");
const { CommandPalette } = await import("../../CommandPalette");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
  mock.module("../../../lib/calls/callManager", () => realCallManager);
  mock.module("convex/react", () => realConvexReact);
  mock.module("next/navigation", () => realNav);
});

const ROOM = "session:conv_room";
const TEAM = "team1";
const member = (id: string, name: string) => ({ _id: id, name, roster_team: TEAM });
const live = { transcript_id: "t1", team_id: TEAM, routes: [], scribe_claim: null } as any;

function seat(store: any, ids: string[]) {
  useInboxStore.setState({ callOccupancy: { ...store.callOccupancy, [ROOM]: ids.map((user_id) => ({ user_id })) } } as any);
}

async function mount() {
  useInboxStore.setState({
    currentUser: { _id: "u-me", name: "Me" },
    teamMembers: [member("u-me", "Me"), member("u-ann", "Ann Lee"), member("u-bo", "Bo Park")],
    teams: [{ _id: TEAM, name: "Team", features: {} }],
    liveRooms: [],
    myCalls: { incoming: [], outgoing: [] },
    callOccupancy: { [ROOM]: [{ user_id: "u-me" }, { user_id: "u-ann" }] },
  } as any);
  const s = useInboxStore.getState() as any;
  s.clientState = { ...(s.clientState ?? {}), ui: { ...(s.clientState?.ui ?? {}), active_team_id: TEAM } };
  useInboxStore.setState({ clientState: s.clientState } as any);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() => root.render(<><AddPeopleButton roomKey={ROOM} live={live} /><CommandPalette /></>));
  return {
    open: () => act(() => container.querySelector<HTMLButtonElement>("button[title^='Add to the call']")!.click()),
    /** The People group's rows, as the person reads them. */
    people: () => {
      const group = [...document.querySelectorAll("[cmdk-group]")].find((g) => g.querySelector("[cmdk-group-heading]")?.textContent === "People");
      return group ? [...group.querySelectorAll("[cmdk-item]")].map((i) => (i.textContent ?? "").trim()) : [];
    },
    unmount: async () => {
      await act(() => (useInboxStore.getState() as any).closePalette?.());
      await act(() => root.unmount());
      container.remove();
    },
  };
}

test("a teammate who leaves while the add picker is open is offered to ring back", async () => {
  const r = await mount();
  await r.open();
  // Ann is in the call when the picker opens; Bo is the one to ring.
  expect(r.people().some((t) => t.includes("Bo Park"))).toBe(true);
  // Ann drops off the call: the roster no longer seats her.
  await act(async () => seat(useInboxStore.getState(), ["u-me"]));
  const ann = r.people().find((t) => t.includes("Ann Lee"));
  expect(ann, "Ann left the call but the open picker still hides her").toBeDefined();
  expect(ann).not.toContain("In the call");
  await r.unmount();
});

test("a teammate the roster still counts as in the call is listed and marked, not removed", async () => {
  const r = await mount();
  await r.open();
  const ann = r.people().find((t) => t.includes("Ann Lee"));
  expect(ann, "a teammate still seated vanishes from People with no sign why").toBeDefined();
  expect(ann).toContain("In the call");
  await r.unmount();
});
