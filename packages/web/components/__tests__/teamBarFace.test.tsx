// THE HEADER IS THE FACE ROW (pl-756 F3).
//
// The avatar bar used to draw its own faces (TeamBarFace) with its own rings
// and its own answer to "is this person in a call". It draws the face row now,
// from the one model every surface reads, and what is pinned here is the
// shell's chrome around that row: the seats come from the model in the
// model's order with the card hung under them; the header caps the row and
// counts the rest; the hover card keeps a person's activity and profile and
// no longer carries a walkie key; the context menu opens on a face; the pop
// out sends the row away and leaves one chip; and the door to the stage is
// there only while a call is up. Built on a hand made row so what is under
// test is the bar, never the derivation.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { withTeamRoster } from "../../test-helpers/teamRoster";
import type { FaceCard, FaceEntry, FaceRow as FaceRowModel, Link } from "../../lib/faces/faceRow";
import type { PushToTalk } from "../../hooks/useWalkie";
import { teamBarSig } from "../presence/memberPresence";
import { walkieFacesSig } from "../presence/useFaceKey";

// ── the world the bar talks to ──────────────────────────────────────────────
//
// Faithful stand ins, never stubs: each real module is spread and exactly the
// export that would reach a microphone, a router or the server is replaced.

const realWalkieHooks = await import("../../hooks/useWalkie");
const ptt: PushToTalk = {
  holding: false,
  locked: false,
  live: false,
  dropped: false,
  capturing: false,
  reason: null,
  press: () => {},
  release: () => {},
};
mock.module("../../hooks/useWalkie", () => ({ ...realWalkieHooks, usePushToTalk: () => ptt }));

mock.module("../../hooks/useOpenDm", () => ({
  useOpenDm: () => () => {},
  useOpenChatPath: () => () => {},
}));
// The card's DM feeder is a server query: the card reads the store instead.
const realChatSync = await import("../../hooks/useChatSync");
mock.module("../../hooks/useChatSync", () => ({ ...realChatSync, useChannelMessagesSync: () => ({}) }));

const nav = { pushed: [] as string[] };
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (p: string) => nav.pushed.push(p) }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

// The row, handed in by the test. The selectors that read the shared row
// (MemberFace's chip, the live rooms) stay real.
const realFaceRowHooks = await import("../../hooks/useFaceRow");
let fakeRow: FaceRowModel;
mock.module("../../hooks/useFaceRow", () => ({ ...realFaceRowHooks, useFaceRow: () => fakeRow }));

const realTeamFeatures = await import("../../lib/teamFeatures");
let callsAvailable = true;
mock.module("../../lib/teamFeatures", () => ({ ...realTeamFeatures, useCallsAvailable: () => callsAvailable }));

// A huddle start would open the device check and reach the server: the card's
// Huddle is pinned by what it asks for.
const realHuddleStart = { ...(await import("../../lib/calls/huddleStart")) };
const huddleStarts: unknown[] = [];
mock.module("../../lib/calls/huddleStart", () => ({ ...realHuddleStart, requestHuddleStart: (req: unknown) => huddleStarts.push(req) }));

// The call this window holds, for your own card's Huddle: the engine's own
// state unless a test puts this window in a room.
const realWalkie = { ...(await import("../../lib/calls/walkie")) };
let callHere: string | null = null;
mock.module("../../lib/calls/walkie", () => ({
  ...realWalkie,
  walkieCallState: () => {
    const real = realWalkie.walkieCallState();
    return callHere ? { ...real, phase: "connected", roomKey: callHere } : real;
  },
}));

// The feeder would open a Convex subscription; the bar paints the store.
const realSyncCollection = await import("../../hooks/useSyncCollection");
mock.module("../../hooks/useSyncCollection", () => ({ ...realSyncCollection, useSyncCollection: () => ({}) }));

// The door's chat count would subscribe to the room's thread; tests set it.
let threadUnread = 0;
const realThreadUnread = await import("../../hooks/useRoomThreadUnread");
mock.module("../../hooks/useRoomThreadUnread", () => ({
  ...realThreadUnread,
  useRoomThreadUnread: () => ({ rows: [], unread: threadUnread }),
}));

// The hover card's session lookups: a router context and a server query.
const realOpenSession = await import("../../hooks/useOpenSession");
mock.module("../../hooks/useOpenSession", () => ({ ...realOpenSession, useOpenSession: () => () => {} }));
const realMissingRow = await import("../../hooks/useMissingSessionRow");
mock.module("../../hooks/useMissingSessionRow", () => ({ ...realMissingRow, useMissingSessionRow: () => null }));

// The context menu is a Radix dropdown in a portal; the bar's wiring is what
// is under test, so the menu renders its items in place.
const realCtx = await import("../ui/context-menu");
mock.module("../ui/context-menu", () => ({
  ...realCtx,
  ContextMenu: ({ state, children }: { state: { menu: { payload: unknown } | null }; children: (p: any) => React.ReactNode }) =>
    state.menu ? <div data-ctx-menu>{children(state.menu.payload)}</div> : null,
  CtxHeader: ({ title }: { title: React.ReactNode }) => <div>{title}</div>,
  CtxItem: ({ children, onSelect }: { children: React.ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  ),
}));

// The pop out: the shell's word on whether the row floats, and the switch.
const realDesktop = await import("../../lib/desktop");
const floating = { available: true, floating: false, set: [] as boolean[] };
mock.module("../../lib/desktop", () => ({
  ...realDesktop,
  useFacesFloating: () => ({
    available: floating.available,
    floating: floating.floating,
    setFloating: (on: boolean) => floating.set.push(on),
  }),
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle,
  // The context menu is a Radix popover: a focus scope and a resize observer.
  MutationObserver: dom.window.MutationObserver,
  CustomEvent: dom.window.CustomEvent,
  FocusEvent: dom.window.FocusEvent,
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { TeamAvatarBar } = await import("../TeamAvatarBar");
const { BAR_FACES } = await import("../../lib/faces/layout");
const { idleSelfFaceSig, resetFaceRow } = await import("../../lib/faces/faceRow");
const { getCallStageOpen, closeCallStage, takeCallThreadRequest } = await import("../../lib/calls/callStage");

afterAll(() => {
  mock.module("../ui/context-menu", () => realCtx);
  mock.module("../../lib/desktop", () => realDesktop);
  mock.module("../../hooks/useFaceRow", () => realFaceRowHooks);
  mock.module("../../hooks/useRoomThreadUnread", () => realThreadUnread);
  mock.module("../../lib/calls/huddleStart", () => realHuddleStart);
  mock.module("../../lib/calls/walkie", () => realWalkie);
  closeDomWindow(dom);
  restoreGlobals();
});

// ── rows by hand ────────────────────────────────────────────────────────────

const ME = "u-me";
const ANN = "u-ann";
const BO = "u-bo";
const TEAM = "k970000000000000000000000000001m";

function entry(id: string, name: string, over: Partial<FaceEntry> = {}): FaceEntry {
  return {
    id,
    name,
    image: undefined,
    me: false,
    tier: "online",
    state: "online",
    level: null,
    video: null,
    muted: false,
    followed: false,
    joinedAgo: null,
    unread: 0,
    ...over,
  };
}
function me(over: Partial<FaceEntry> = {}): FaceEntry {
  return entry(ME, "Me", { me: true, tier: "me", state: "in-call", ...over });
}
function rowOf(entries: FaceEntry[], links: Link[] = [], card: FaceCard = { kind: "none" }): FaceRowModel {
  const mine = entries.find((e) => e.me) ?? null;
  return { entries, links, card, me: mine, room: mine ? "dm:u-ann:u-me" : null };
}
const link = (to: string, kind: Link["kind"]): Link => ({ from: ME, to, kind });
const liveCard: FaceCard = { kind: "live", roomKey: "dm:u-ann:u-me", title: "Ann", end: true, mute: true, muted: false, words: null, hearing: null };

const member = (id: string, name: string) => ({ _id: id, name, presence_state: "active", github_username: name.toLowerCase() });

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  fakeRow = rowOf([entry(ANN, "Ann"), entry(BO, "Bo")]);
  callsAvailable = true;
  callHere = null;
  resetFaceRow();
  huddleStarts.length = 0;
  floating.available = true;
  floating.floating = false;
  floating.set = [];
  nav.pushed = [];
  closeCallStage();
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" },
    ...withTeamRoster([member(ME, "Me"), member(ANN, "Ann"), member(BO, "Bo")], { team: TEAM, clientState: useInboxStore.getState().clientState }),
    callOccupancy: {},
    liveRooms: [],
    followLeaderId: null,
  } as any);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

async function mount() {
  host = dom.window.document.body.appendChild(dom.window.document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<TeamAvatarBar />));
  const fire = async (el: Element, type: string) => {
    await act(async () => {
      el.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true }));
    });
  };
  return {
    draw: async (row: FaceRowModel) => {
      fakeRow = row;
      // The mocked hook reads the module variable, so a re-render is what
      // hands the bar the new row.
      await act(async () => root!.render(<TeamAvatarBar key={Math.random()} />));
    },
    q: <T extends Element = HTMLElement>(sel: string) => host!.querySelector(sel) as T | null,
    all: (sel: string) => Array.from(host!.querySelectorAll(sel)) as HTMLElement[],
    seat: (id: string) => host!.querySelector(`[data-face-id="${id}"]`) as HTMLElement,
    face: (id: string) => host!.querySelector(`[data-face-id="${id}"] .face`) as HTMLElement,
    fire,
    html: () => host!.innerHTML,
  };
}

// ── the row in the header ───────────────────────────────────────────────────

describe("the header draws the model's row", () => {
  test("one seat per entry, in the model's order, with me at the head and the link before the face", async () => {
    fakeRow = rowOf([me({ state: "speaking", level: "mic" }), entry(ANN, "Ann", { tier: "linked", state: "hearing-me" }), entry(BO, "Bo")], [link(ANN, "tx")]);
    const h = await mount();
    expect(h.all("[data-face-id]").map((el) => el.dataset.faceId)).toEqual([ME, ANN, BO]);
    expect(h.face(ANN).getAttribute("data-state")).toBe("hearing-me");
    expect(h.q(".face-link")?.getAttribute("data-link-kind")).toBe("tx");
    // The bar says something is live, for the styles that hide it otherwise.
    expect(h.q(".people-bar")?.getAttribute("data-live")).toBe("1");
  });

  test("the card hangs under the row, and the door to the stage stands beside it only while a call is up", async () => {
    const h = await mount();
    expect(h.q(".engagement-card")).toBeNull();
    expect(h.q("[data-open-call]")).toBeNull();
    await h.draw(rowOf([me(), entry(ANN, "Ann", { tier: "linked", state: "live-with-me" })], [link(ANN, "call")], liveCard));
    const card = h.q(".engagement-card")!;
    expect(card.getAttribute("data-density")).toBe("bar");
    expect(card.closest(".face-row")).not.toBeNull();
    expect(h.q("[data-open-call]")).not.toBeNull();
    // A listen offers the card's answers, not the stage.
    await h.draw(
      rowOf([me(), entry(ANN, "Ann", { tier: "linked", state: "talking-to-me" })], [link(ANN, "rx")], {
        kind: "incoming", roomKey: "dm:u-ann:u-me", from: ANN, name: "Ann", reply: true, join: true, snooze: true,
        words: { stage: "incoming", badge: "INCOMING", hint: "Ann is talking to you." },
      }),
    );
    expect(h.q(".engagement-card")).not.toBeNull();
    expect(h.q("[data-open-call]")).toBeNull();
    // My own burst is a voice, not a call: the card, and no stage.
    await h.draw(rowOf([me({ state: "speaking", level: "mic" }), entry(ANN, "Ann", { tier: "linked", state: "hearing-me" })], [link(ANN, "tx")], { ...liveCard, mute: false }));
    expect(h.q(".engagement-card")).not.toBeNull();
    expect(h.q("[data-open-call]")).toBeNull();
  });

  test("Expand opens the stage in a browser, and nothing opens it on its own", async () => {
    fakeRow = rowOf([me(), entry(ANN, "Ann", { tier: "linked", state: "live-with-me" })], [link(ANN, "call")], liveCard);
    const h = await mount();
    expect(getCallStageOpen()).toBe(false);
    await h.fire(h.q("[data-open-call]")!, "click");
    expect(getCallStageOpen()).toBe(true);
  });

  test("the door wears the count of what was typed in the call's chat", async () => {
    fakeRow = rowOf([me(), entry(ANN, "Ann", { tier: "linked", state: "live-with-me" })], [link(ANN, "call")], liveCard);
    threadUnread = 0;
    let h = await mount();
    expect(h.q("[data-open-call]")!.textContent).toBe("");
    expect(h.q("[data-open-call]")!.getAttribute("aria-label")).toBe("Expand the call");
    threadUnread = 3;
    h = await mount();
    expect(h.q("[data-open-call]")!.textContent).toBe("3");
    expect(h.q("[data-open-call]")!.getAttribute("aria-label")).toBe("Expand the call, 3 new in its chat");
    // The count is why they clicked: the stage opens on its thread.
    await h.fire(h.q("[data-open-call]")!, "click");
    expect(takeCallThreadRequest()).toBe(true);
    closeCallStage();
    threadUnread = 0;
  });

  test("the header caps the row and counts the rest; me and the linked faces are never cut", async () => {
    const crowd = Array.from({ length: BAR_FACES + 3 }, (_, i) => entry(`u-${i}`, `Person ${i}`));
    fakeRow = rowOf([me(), entry(ANN, "Ann", { tier: "linked", state: "live-with-me" }), ...crowd], [link(ANN, "call")], liveCard);
    const h = await mount();
    const ids = h.all("[data-face-id]").map((el) => el.dataset.faceId);
    expect(ids.length).toBe(BAR_FACES);
    expect(ids.slice(0, 2)).toEqual([ME, ANN]);
    expect(h.q("[data-overflow]")?.textContent).toBe(`+${crowd.length + 2 - BAR_FACES}`);
  });

  test("the count keeps the people's rhythm and one huddle button follows it", async () => {
    // The count keeps the row's own gap (the bar's 4px and 2px of its own is
    // the 6px between faces). Popping the row out lives in the palette, so the
    // huddle button is the only control after the roster.
    const crowd = Array.from({ length: BAR_FACES + 3 }, (_, i) => entry(`u-${i}`, `Person ${i}`));
    fakeRow = rowOf([me(), entry(ANN, "Ann", { tier: "linked", state: "live-with-me" }), ...crowd], [link(ANN, "call")], liveCard);
    const h = await mount();
    expect(h.q("[data-overflow]")?.className.split(" ")).toContain("ml-0.5");
    const controls = h.all(".people-bar > button:not([data-overflow])");
    expect(controls.map((el) => el.hasAttribute("data-huddle"))).toEqual([true]);
    expect(controls[0].className.split(" ")).toContain("ml-1");
    // The door to the stage is not a header control: it rides the call's card.
    expect(h.q(".engagement-card [data-open-call]")).not.toBeNull();
  });

  test("the huddle button opens the new huddle field", async () => {
    const h = await mount();
    await h.fire(h.q("[data-huddle]")!, "click");
    expect(useInboxStore.getState().createModal).toBe("huddle");
    useInboxStore.getState().closeCreateModal();
  });

  test("no huddle button while calls are off", async () => {
    callsAvailable = false;
    const h = await mount();
    expect(h.q(".people-bar")).not.toBeNull();
    expect(h.q("[data-huddle]")).toBeNull();
  });

  test("with nobody on the roster the bar is only its feeder", async () => {
    useInboxStore.setState({ teamMembers: [] } as any);
    const h = await mount();
    expect(h.q(".people-bar")).toBeNull();
  });
});

// ── your own face ───────────────────────────────────────────────────────────

describe("your own face", () => {
  // The engine wakes the row on a call change; here the memo is dropped by hand.
  const holdCall = (room: string) => {
    callHere = room;
    resetFaceRow();
  };
  const openCard = async (h: Awaited<ReturnType<typeof mount>>, id: string) => {
    await h.fire(h.face(id), "click");
    return h.q("[data-member-card]")!;
  };

  test("leads the row with no call up, and its card is the status switch with Huddle beside it", async () => {
    const h = await mount();
    expect(h.all("[data-face-id]").map((el) => el.dataset.faceId)).toEqual([ME, ANN, BO]);
    expect(h.face(ME).getAttribute("data-me")).toBe("1");
    // An idle face of mine is not something happening on the row.
    expect(h.q(".people-bar")?.getAttribute("data-live")).toBeNull();
    const card = await openCard(h, ME);
    expect(card.querySelector(".face-card-you")).not.toBeNull();
    expect(Array.from(card.querySelectorAll(".face-card-status")).map((b) => b.textContent)).toEqual(["available", "busy", "away"]);
    const self = card.querySelector(".face-card-self")!;
    expect(self.querySelector("[data-switch]")).not.toBeNull();
    expect(Array.from(self.querySelectorAll(".face-action-word")).map((w) => w.textContent)).toEqual(["Huddle"]);
    // A huddle with yourself: the room of one, nobody rung.
    await h.fire(self.querySelector(".face-action-ring")!, "click");
    expect(huddleStarts).toEqual([{ roomKey: `dm:${ME}`, hint: "Only you" }]);
  });

  test("while your room of one is live, Huddle joins it", async () => {
    useInboxStore.setState({
      liveRooms: [{ room_key: `dm:${ME}`, team_id: TEAM, can_join: true, redacted: false, private: true, members: [{ user_id: ME, user_name: "Me" }] }],
    } as any);
    const h = await mount();
    const card = await openCard(h, ME);
    expect(Array.from(card.querySelectorAll(".face-card-self .face-action-word")).map((w) => w.textContent)).toEqual(["Join huddle"]);
  });

  test("in your huddle in this window, Huddle says so and does nothing", async () => {
    holdCall(`dm:${ME}`);
    const h = await mount();
    const card = await openCard(h, ME);
    const button = card.querySelector(".face-card-self .face-action-ring") as HTMLButtonElement;
    expect(button.textContent).toContain("In huddle");
    expect(button.disabled).toBe(true);
  });

  test("on somebody else's call, your card offers no Huddle to pull you out of it", async () => {
    holdCall(`dm:${ANN}:${ME}`);
    const h = await mount();
    const card = await openCard(h, ME);
    expect(card.querySelectorAll(".face-card-status").length).toBe(3);
    expect(card.querySelector(".face-action-ring")).toBeNull();
  });

  test("with calls off the card keeps the status switch and has no Huddle", async () => {
    callsAvailable = false;
    const h = await mount();
    const card = await openCard(h, ME);
    expect(card.querySelectorAll(".face-card-status").length).toBe(3);
    expect(card.querySelector(".face-action-ring")).toBeNull();
  });

  test("in Personal the row is you alone, your card read off your own user doc", async () => {
    useInboxStore.setState({
      currentUser: { _id: ME, name: "Me", status: "busy" },
      teamMembers: [],
      clientState: { ...useInboxStore.getState().clientState, ui: { ...useInboxStore.getState().clientState.ui, active_team_id: null } },
    } as any);
    fakeRow = rowOf([]);
    const h = await mount();
    expect(h.all("[data-face-id]").map((el) => el.dataset.faceId)).toEqual([ME]);
    expect(h.q("[data-overflow]")).toBeNull();
    // You alone are not something happening: the minimal style still hides the bar.
    expect(h.q(".people-bar")?.getAttribute("data-live")).toBeNull();
    const card = await openCard(h, ME);
    expect(card.querySelector('.face-card-status[data-on="busy"]')).not.toBeNull();
    expect(Array.from(card.querySelectorAll(".face-card-self .face-action-word")).map((w) => w.textContent)).toEqual(["Huddle"]);
  });

  test("your face wakes the bar on what it draws, never on a heartbeat of your user doc or roster row", () => {
    const st = useInboxStore.getState();
    const before = idleSelfFaceSig(st);
    expect(before).not.toBe("");
    // A heartbeat: a new user doc and roster row, nothing a face draws moved.
    const beat = {
      ...st,
      currentUser: { ...st.currentUser, last_heartbeat: Date.now() },
      teamMembers: st.teamMembers.map((m: any) => ({ ...m, last_heartbeat: Date.now() })),
    };
    expect(idleSelfFaceSig(beat)).toBe(before);
    // Your status and your picture do move it.
    const busy = { ...st, teamMembers: st.teamMembers.map((m: any) => (m._id === ME ? { ...m, status: "busy" } : m)) };
    expect(idleSelfFaceSig(busy)).not.toBe(before);
    const photo = { ...st, teamMembers: st.teamMembers.map((m: any) => (m._id === ME ? { ...m, image: "https://x/me.png" } : m)) };
    expect(idleSelfFaceSig(photo)).not.toBe(before);
    // In Personal, read off the user doc the same way.
    const personal = { ...st, teamMembers: [], clientState: { ...st.clientState, ui: { ...st.clientState.ui, active_team_id: null } } };
    const p0 = idleSelfFaceSig(personal);
    expect(idleSelfFaceSig({ ...personal, currentUser: { ...st.currentUser, last_heartbeat: 1 } })).toBe(p0);
    expect(idleSelfFaceSig({ ...personal, currentUser: { ...st.currentUser, status: "away" } })).not.toBe(p0);
  });

  test("in Personal with calls on in none of your teams, nothing is drawn", async () => {
    callsAvailable = false;
    useInboxStore.setState({
      teamMembers: [],
      clientState: { ...useInboxStore.getState().clientState, ui: { ...useInboxStore.getState().clientState.ui, active_team_id: null } },
    } as any);
    fakeRow = rowOf([]);
    const h = await mount();
    expect(h.q(".people-bar")).toBeNull();
  });
});

// ── the chrome around the row ───────────────────────────────────────────────

describe("the one card under a face", () => {
  test("opens after a dwell on a face: the person, what they are doing, the profile door, the reply box and the call actions, and no second photo", async () => {
    const h = await mount();
    await h.fire(h.face(ANN), "mouseover");
    expect(h.q("[data-member-card]")).toBeNull();
    await act(async () => {
      await Bun.sleep(180);
    });
    const card = h.q("[data-member-card]")!;
    expect(card).not.toBeNull();
    // Inside the row, under the face's own seat band.
    expect(card.closest(".face-row")).not.toBeNull();
    expect(card.textContent).toContain("Ann");
    // The face on the row is the picture; the card never repeats it.
    expect(card.querySelector("img")).toBeNull();
    // Talk and a huddle under the reply box: what you can do, on the card.
    expect(h.all("[data-member-card] .face-action-word").map((w) => w.textContent)).toEqual(["Talk", "Huddle"]);
    expect(card.querySelector(".fc-reply input")).not.toBeNull();
    // The profile door.
    await h.fire(card.querySelector("[data-door]")!, "click");
    expect(nav.pushed).toEqual(["/org/@ann"]);
    expect(h.q("[data-member-card]")).toBeNull();
  });

  test("a click pins the same card; there is never a second popup under a face", async () => {
    const h = await mount();
    await h.fire(h.face(ANN), "mouseover");
    await act(async () => {
      await Bun.sleep(180);
    });
    expect(h.all("[data-member-card]").length).toBe(1);
    await h.fire(h.face(ANN), "click");
    expect(h.all("[data-member-card]").length).toBe(1);
    expect(h.q(".people-face-actions")).toBeNull();
    expect(h.face(ANN).getAttribute("aria-expanded")).toBe("true");
    // Pinned: the pointer leaving does not drop it.
    await h.fire(h.seat(ANN), "mouseout");
    await act(async () => {
      await Bun.sleep(260);
    });
    expect(h.q("[data-member-card]")).not.toBeNull();
  });

  test("a hovered card lets go when the pointer leaves, and switches faces at once", async () => {
    const h = await mount();
    await h.fire(h.face(ANN), "mouseover");
    await act(async () => {
      await Bun.sleep(180);
    });
    expect(h.q("[data-member-card]")!.textContent).toContain("Ann");
    await h.fire(h.seat(ANN), "mouseout");
    await h.fire(h.seat(BO), "mouseover");
    expect(h.q("[data-member-card]")!.textContent).toContain("Bo");
    await h.fire(h.seat(BO), "mouseout");
    await act(async () => {
      await Bun.sleep(260);
    });
    expect(h.q("[data-member-card]")).toBeNull();
  });
});

describe("the context menu", () => {
  test("opens on a face with the person's name and the profile door", async () => {
    const h = await mount();
    await h.fire(h.face(BO), "contextmenu");
    const menu = h.q("[data-ctx-menu]")!;
    expect(menu).not.toBeNull();
    expect(menu.textContent).toContain("Bo");
    expect(menu.textContent).toContain("Open profile");
  });
});

describe("the pop out", () => {
  test("while the faces float the header keeps one chip, which docks them", async () => {
    floating.floating = true;
    const h = await mount();
    expect(h.q("[data-face-id]")).toBeNull();
    const chip = h.q("[data-dock-faces]")!;
    // It says what a click does, in the float's own verb.
    expect(chip.textContent).toContain("Dock faces");
    await h.fire(chip, "click");
    expect(floating.set).toEqual([false]);
  });
});

// ── wake discipline ─────────────────────────────────────────────────────────

describe("the bar wakes on what it draws", () => {
  const roster = (over: any = {}) => ({
    _id: "u_ann",
    name: "Ann Diaz",
    image: "a.png",
    presence_state: "active",
    presence_input_at: 1_700_000_000_000,
    ...over,
  });

  test("heartbeats move nothing: the row's roster signature sleeps through a re-push", () => {
    const before = teamBarSig([roster()]);
    // Everything a presence heartbeat touches, and nothing a 32px face draws.
    const after = teamBarSig([
      roster({
        presence_input_at: 1_700_000_600_000,
        recent_session_messages: 42,
        recent_session_updated: 1_700_000_600_000,
        recent_session_last_message: "still going",
        daemon_last_seen: 1_700_000_600_000,
      }),
    ]);
    expect(after).toBe(before);
  });

  test("a face that changes wakes it", () => {
    const before = teamBarSig([roster()]);
    expect(teamBarSig([roster({ in_huddle: true })])).not.toBe(before);
    expect(teamBarSig([roster({ status: "busy" })])).not.toBe(before);
    expect(teamBarSig([roster({ image: "b.png" })])).not.toBe(before);
    expect(teamBarSig([roster({ name: "Ann D" })])).not.toBe(before);
    expect(teamBarSig([roster({ in_room_key: "dm:a:b" })])).not.toBe(before);
  });

  const status = (over: any = {}) =>
    ({
      sending: null,
      incoming: null,
      liveRoom: null,
      unavailable: null,
      canReply: false,
      asr: "live",
      error: null,
      ...over,
    }) as any;

  test("the walkie signature the faces read moves on the three facts a face draws", () => {
    const quiet = walkieFacesSig(status());
    expect(walkieFacesSig(status({ incoming: { fromUserId: "u_ann" } }))).not.toBe(quiet);
    expect(walkieFacesSig(status({ sending: { roomKey: "dm:a:b" } }))).not.toBe(quiet);
    expect(walkieFacesSig(status({ liveRoom: { key: "dm:a:b", mode: "call", since: 1_000 } }))).not.toBe(quiet);
  });

  test("and holds still through the engine's own bookkeeping", () => {
    const quiet = walkieFacesSig(status());
    // The recognizer going down, a reply becoming possible, an error clearing:
    // engine churn that changes no pixel of a face, on a surface mounted for
    // the life of the app. A room held as a burst is the face row's business
    // now (isInHuddle reads the row's links), so it moves this signature no more.
    expect(walkieFacesSig(status({ asr: "unavailable" }))).toBe(quiet);
    expect(walkieFacesSig(status({ canReply: true }))).toBe(quiet);
    expect(walkieFacesSig(status({ error: "that burst did not send" }))).toBe(quiet);
    expect(walkieFacesSig(status({ liveRoom: { key: "dm:a:b", mode: "burst", since: 1_000 } }))).toBe(quiet);
  });
});
