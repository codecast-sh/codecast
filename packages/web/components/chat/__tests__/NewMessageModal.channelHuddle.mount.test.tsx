// A channel picked in the New huddle field starts the huddle its header button
// starts: the dialog names who it buzzes and Start rings them (ct-123443, where
// the pick asked for no ring and the caller sat in the room alone).
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { mockInboxStore } from "../../__tests__/mockInboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const KEYS = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "Event", "MouseEvent", "CustomEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"];
const was = new Map(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
for (const k of KEYS) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: (dom.window as any)[k] });
(dom.window as any).HTMLElement.prototype.scrollIntoView = () => {};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const team = [
  { _id: "me", name: "Mina Okafor" },
  { _id: "theo", name: "Theo Lind" },
  { _id: "priya", name: "Priya Nair" },
].map((m) => ({ ...m, roster_team: "t1" }));
const rail = [
  { id: "design", name: "design" },
  { id: "launch", name: "launch", kind: "private", memberIds: ["me", "priya"] },
  { id: "lobby", name: "lobby", kind: "community" },
  { id: "trio", name: "", kind: "dm", dmMemberIds: ["theo", "priya"] },
];
let occupancy: Record<string, any[]> = {};
let feed = { answered: true, caughtUp: true };
let roster: any[] = team;
let closed = 0;
mockInboxStore(() => ({
  currentUser: { _id: "me" }, teamMembers: roster, clientState: { ui: { active_team_id: "t1" } }, teams: [{ _id: "t1" }],
  call: { phase: "idle", roomKey: null }, callOccupancy: occupancy, liveRooms: [], callFeed: feed,
}));

const stub = async (path: string, over: (real: any) => object) => {
  const real = { ...(await import(path)) };
  mock.module(path, () => ({ ...real, ...over(real) }));
  afterAll(() => { mock.module(path, () => real); });
};
const starts: any[] = [];
const joins: string[] = [];
await stub("../../../hooks/useChatSync", () => ({ useChatRail: () => rail }));
await stub("../../../hooks/useOpenDm", () => ({ useOpenDm: () => () => {} }));
await stub("next/navigation", () => ({ useRouter: () => ({ push() {} }) }));
await stub("../../../lib/calls/actions", () => ({
  startHuddle: async (opts: any) => { starts.push(opts); },
  joinCall: async (room: string) => { joins.push(room); },
}));
await stub("../../ui/dialog", () => ({
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { renderToStaticMarkup } = await import("react-dom/server");
const { NewMessageModal } = await import("../NewMessageModal");
const { Heading } = await import("../../calls/HuddleStartDialog");
const gate = await import("../../../lib/calls/huddleStart");
let unregister = gate.registerHuddleStartHost();

const host = document.body.appendChild(document.createElement("div"));
const root = createRoot(host);
afterAll(async () => {
  unregister();
  await act(async () => root.unmount());
  closeDomWindow(dom);
  for (const [k, d] of was) d ? Object.defineProperty(globalThis, k, d) : delete (globalThis as any)[k];
});
beforeEach(() => {
  gate.closeHuddleStart();
  starts.length = joins.length = 0;
  occupancy = {};
  feed = { answered: true, caughtUp: true };
  roster = team;
  closed = 0;
});

const rowOf = async (name: string) => {
  await act(async () => root.render(<NewMessageModal key={name + Math.random()} intent="huddle" onClose={() => { closed++; }} />));
  const row = [...host.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes(name));
  if (!row) throw new Error(`no row for ${name}: ${host.textContent}`);
  return row;
};
const pick = async (name: string) => {
  const row = await rowOf(name);
  await act(async () => row.click());
  return gate.pendingHuddleStart();
};
const reach = (req: any) =>
  renderToStaticMarkup(<Heading req={req} isPrivate={false} setPrivate={() => {}} />).match(/data-huddle-reach[^>]*>([^<]*)</)?.[1];

test("a channel pick names who it buzzes, and Start rings the channel", async () => {
  const req = await pick("design");
  expect(reach(req)).toBe("Buzzes the whole team: Theo and Priya");
  expect(starts).toEqual([]);
  gate.runHuddleStart(req!);
  expect(starts).toEqual([{ roomKey: "channel:design", toUserIds: [], anchorTitle: "#design", ringChannel: true, private: undefined }]);
  expect(joins).toEqual([]);
});

test("a private channel buzzes its members alone", async () => {
  expect(reach(await pick("launch"))).toBe("Buzzes Priya");
});

test("a live channel is joined at once and rings nobody", async () => {
  occupancy = { "channel:design": [{ user_id: "theo", user_name: "Theo Lind" }] };
  expect(await pick("design")).toBeNull();
  expect(joins).toEqual(["channel:design"]);
  expect(starts).toEqual([]);
});

test("a community channel, which the server refuses to ring, is only joined", async () => {
  gate.runHuddleStart((await pick("lobby"))!);
  expect(joins).toEqual(["channel:lobby"]);
  expect(starts).toEqual([]);
});

test("a group conversation still rings its members", async () => {
  gate.runHuddleStart((await pick("Theo, Priya"))!);
  expect(starts.map((s) => [s.toUserIds, s.ringChannel])).toEqual([[["theo", "priya"], undefined]]);
});

test("with the device check off, the row has named the whole team before the pick rings it", async () => {
  unregister();
  try {
    expect((await rowOf("design")).textContent).toContain("Buzzes the whole team: Theo and Priya");
    expect((await rowOf("launch")).textContent).toContain("Buzzes Priya");
    expect(starts).toEqual([]);
    await pick("design");
    expect(starts.map((s) => [s.roomKey, s.ringChannel])).toEqual([["channel:design", true]]);
  } finally {
    unregister = gate.registerHuddleStartHost();
  }
});

test("a channel waits while who it buzzes, or whether it is live, is unknown", async () => {
  for (const set of [() => { roster = []; }, () => { roster = team; feed = { answered: false, caughtUp: true }; }]) {
    set();
    expect((await rowOf("design")).getAttribute("aria-disabled")).toBe("true");
    expect(await pick("design")).toBeNull();
    // Enter on the highlighted row is the same pick.
    const row = await rowOf("design");
    await act(async () => { row.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true })); });
    const input = host.querySelector("input")!;
    await act(async () => { input.dispatchEvent(new (dom.window as any).KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect([starts, joins, closed, gate.pendingHuddleStart()]).toEqual([[], [], 0, null]);
  }
});

test("a live channel joins even before the member list has loaded", async () => {
  roster = [];
  occupancy = { "channel:design": [{ user_id: "theo" }] };
  expect((await rowOf("design")).textContent).toContain("Huddle live");
  await pick("design");
  expect(joins).toEqual(["channel:design"]);
});
