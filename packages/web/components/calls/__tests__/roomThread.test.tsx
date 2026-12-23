// Mounts the room thread in jsdom and checks what the reader sees: the empty
// room as one card with its two ways forward, an event line naming who did
// what, a passage folded to its preview that opens on click, and the
// composer's placeholder naming the one agent in the room.
//
// `bun test components/calls` runs this file in ONE process with the other
// mount tests, and mock.module is process global and permanent, so every
// module mocked here is spread from the real one and put back in afterAll,
// the way followInCall does for callManager.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { characterOf } from "@codecast/shared/contracts/sessionCharacter";
import { clip } from "../roomThreadModel";
import { fmtClock as fmtWallClock } from "../../triggerCadence";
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
const mutated: unknown[] = [];
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQueries: () => ({}),
  useQuery: () => undefined,
  useMutation: () => async (args: unknown) => void mutated.push(args),
  useConvex: () => ({ mutation: async () => {} }),
}));
// The live call the thread's Scribe row reads (transcripts.getLive, tail 1); every other read is the real hook.
let scribeLive: any = undefined;
const realNoThrow = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({
  ...realNoThrow,
  useQueryNoThrow: (q: any, args: any) => {
    const real = realNoThrow.useQueryNoThrow(q, args);
    return args !== "skip" && args?.tail === 1 && args?.room_key ? { ...real, data: scribeLive } : real;
  },
}));
const { useInboxStore } = await import("../../../store/inboxStore");
const { RoomThread } = await import("../RoomThread");
const { RecapFullNotes } = await import("../RecapNotes");

// Names and faces here are characters, which need Characters on (off by default).
beforeEach(async () => { (await import("../../../test-helpers/characters")).setCharacters(true); });

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
// The composer measures its own row; jsdom has no observer to do it with.
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(dom.window as any).ResizeObserver = TestResizeObserver;
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: TestResizeObserver,
  MutationObserver: dom.window.MutationObserver,
  // useFrameTheme posts the theme to a framed page on the next frame.
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
// react-dom/client decides at load whether a DOM exists, so it is loaded
// here, after the globals above, not as a static import.
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
  mock.module("../../../lib/calls/callManager", () => realCallManager);
  mock.module("convex/react", () => realConvexReact);
  mock.module("../../../hooks/useQueryNoThrow", () => realNoThrow);
});

const roots = new WeakMap<HTMLElement, ReturnType<typeof createRoot>>();
async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.set(container, root);
  await act(() => root.render(node));
  return { container, unmount: () => act(() => root.unmount()) };
}
/** The root a render made, to render the same tree again with new props. */
const root = (r: { container: HTMLElement }) => roots.get(r.container)!;

const ROOM = "session:conv_room";
const START = 1_700_000_000_000;
const seg = (seq: number, speaker: string, text: string, t0: number) => ({
  seq,
  speaker_id: speaker.toLowerCase(),
  speaker_name: speaker,
  text,
  t0,
  t1: t0 + 2000,
  at: START + t0,
});
const call = (over: Partial<any> = {}) => ({
  _id: "t1",
  status: "live",
  started_at: START,
  segments: [],
  summary: null,
  action_items: [],
  routes: [],
  ...over,
});

test("the empty room is one card with the two ways forward", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [], sessions: {} } as any);
  // A session's own room: its agent joins the moment transcription starts,
  // so transcribing leads and adding is for another agent. The session row
  // has not landed, so the card does not name it.
  const r = await render(
    <RoomThread roomKey={ROOM} call={null} rows={[]} liveTranscriptId={null} surface="stage" seated />,
  );
  const card = r.container.querySelector(".rt-empty")!;
  expect(card.textContent).toContain("Switch transcription on and this session's agent hears the room and answers here.");
  const buttons = [...card.querySelectorAll("button")].map((b) => b.textContent?.trim());
  expect(buttons).toEqual(["Transcribe", "Add another agent"]);
  // The card is the one call to add an agent: the header's own button steps
  // aside while it is on screen. The composer is there.
  expect(r.container.querySelector(".rt-head .rt-add")).toBeNull();
  expect(r.container.querySelector("textarea")?.getAttribute("placeholder")).toBe("Message the room");
  // Every button of the thread's own has a title (the composer is team chat's).
  for (const b of r.container.querySelectorAll("button")) {
    if (b.closest(".rt-foot")) continue;
    expect(b.getAttribute("title") ?? b.getAttribute("aria-label")).toBeTruthy();
  }
  await r.unmount();

  // Once the session row is there the card names its agent.
  useInboxStore.setState({
    sessions: { conv_room: { _id: "conv_room", title: "Room agent", agent_type: "claude_code", agent_status: "idle" } },
  } as any);
  const named = await render(
    <RoomThread roomKey={ROOM} call={null} rows={[]} liveTranscriptId={null} surface="stage" seated />,
  );
  const name = characterOf({ _id: "conv_room" }).name;
  expect(named.container.querySelector(".rt-empty p")?.textContent).toBe(`Switch transcription on and ${name} hears the room and answers here.`);
  expect(named.container.querySelector<HTMLButtonElement>(".rt-empty button")?.getAttribute("title")).toBe(
    `Start transcribing: ${name} joins the room and answers here`,
  );
  await named.unmount();

  // A room with no agent of its own: adding one leads, transcribing alone is the quiet way.
  const channel = await render(
    <RoomThread roomKey="channel:ch1" call={null} rows={[]} liveTranscriptId={null} surface="stage" seated />,
  );
  const plain = channel.container.querySelector(".rt-empty")!;
  expect(plain.textContent).toContain("Add an agent to the room. It hears the room and answers here.");
  expect([...plain.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["Add an agent", "Transcribe without one"]);
  await channel.unmount();
  // The first render of the file loads the composer and its markdown; on a
  // loaded machine that alone passes the default 5 s.
}, 30_000);

const eventTexts = (root: Element) =>
  [...root.querySelectorAll(".rt-event")].map((e) => e.textContent?.replace(/\d{1,2}:\d{2}(\s?[AP]M)?$/, "").trim());

test("an event row names who did what, explains an agent once, and the room's own agent is simply in the room", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const agent = { conversation_id: "conv_other", short_id: "jx7other", title: "Team huddle", agent_type: "claude_code" };
  const own = { conversation_id: "conv_room", short_id: "jx7room", title: "Room agent", agent_type: "claude_code" };
  const rows = [
    { _id: "e0", user_id: "u-me", user_name: "Ashot P", text: "", at: START + 100, mine: false, agent: own, event: "agent_joined" },
    { _id: "e1", user_id: "u-ann", user_name: "Ann Lee", text: "", at: START + 500, mine: false, agent, event: "agent_joined" },
    { _id: "e2", user_id: "u-me", user_name: "Ashot P", text: "", at: START + 900, mine: false, agent: null, event: "transcribe_off" },
  ];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call()} rows={rows as any} liveTranscriptId="t1" surface="stage" seated />,
  );
  const events = eventTexts(r.container);
  expect(events[0]).toBe("Room agent is in the room · it hears the room and answers here");
  expect(events[1]).toBe("Ann added Team huddle");
  expect(events[2]).toBe("You switched transcription off");
  // Event rows are not chat lines and never group with one.
  expect(r.container.querySelectorAll(".rt-line").length).toBe(0);
  // Events alone do not make a room busy: the empty card still leads, and
  // the events sit under it.
  const card = r.container.querySelector(".rt-empty")!;
  expect(card).not.toBeNull();
  expect(card.compareDocumentPosition(r.container.querySelector(".rt-event")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await r.unmount();
});

test("a deleted recording says which stretch went, its start and stop say they are gone, and every recording line holds the call clock", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const me = { user_id: "u-me", user_name: "Ashot P", text: "", mine: false, agent: null, transcript_id: "t1" };
  const rows = [
    { ...me, _id: "r1", at: START + 132_000, event: "record_on", event_run_id: "run1" },
    { ...me, _id: "r2", at: START + 371_000, event: "record_off", event_reason: "pressed", event_run_id: "run1" },
    // run1's save failed after its stop: said as its own line, with no moment.
    { ...me, _id: "r2b", at: START + 1_600_000, event: "record_lost", event_reason: "failed", event_run_id: "run1", text: "LiveKit never finished saving this recording." },
    { ...me, _id: "r3", at: START + 1_930_000, event: "record_on", event_run_id: "run2" },
    { ...me, _id: "r4", at: START + 2_045_000, event: "record_off", event_reason: "huddle_ended", event_run_id: "run2" },
    { ...me, _id: "r5", at: START + 4_000_000, event: "record_deleted", event_run_id: "run2", event_span: { from_ms: 1_935_000, to_ms: 2_040_000 } },
  ];
  // The page's clock: run1 still has video at its moments, run2 has none.
  const momentAt = (at: number) => {
    const ms = at - START;
    return { label: `c${Math.round(ms / 1000)}`, onSeek: ms < 400_000 ? () => {} : null };
  };
  const selection = { isSelected: () => false, onTurnClick: () => {}, momentAt };
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ status: "ended", ended_at: START + 2_050_000 })} rows={rows as any} liveTranscriptId={null} surface="page" seated={false} selection={selection} />,
  );
  const lines = [...r.container.querySelectorAll(".rt-event")];
  const words = lines.map((e) => e.querySelector(".flex-1")?.textContent);
  expect(words).toEqual([
    "You started recording",
    "You stopped recording",
    "Recording could not be saved. LiveKit never finished saving this recording.",
    "You started recording (deleted)",
    "Recording stopped when the huddle ended (deleted)",
    "You deleted the recording from 32:15 to 34:00",
  ]);
  // A moment with video is a button; one without is plain time in the same
  // column; the delete holds the column empty. A deleted run's start and
  // stop sit at the edges of the stretch its delete names, never at their
  // own event times, so one run reads as one pair of times.
  const clocks = lines.map((e) => {
    const c = e.querySelector(".min-w-\\[3\\.25rem\\]");
    return c ? [c.tagName, c.textContent] : null;
  });
  expect(clocks).toEqual([
    ["BUTTON", "c132"],
    ["BUTTON", "c371"],
    ["SPAN", ""],
    ["SPAN", "32:15"],
    ["SPAN", "34:00"],
    ["SPAN", ""],
  ]);
  await r.unmount();
});

// A picture of the call put on a public link is something the room hears,
// with the moment it shows; a kind of line this build does not know says
// nothing rather than reading as a transcription switch.
test("a picture shared by link is a line with its moment; an unknown kind of line says nothing", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const ann = { user_id: "u-ann", user_name: "Ann Lee", mine: false, agent: null, transcript_id: "t1" };
  const rows = [
    { ...ann, _id: "f1", at: START + 200_000, event: "frame_shared", text: "cl-117@2:30" },
    { ...ann, _id: "f2", at: START + 210_000, event: "something_newer", text: "" },
  ];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ status: "ended", ended_at: START + 2_050_000 })} rows={rows as any} liveTranscriptId={null} surface="page" seated={false} />,
  );
  const words = [...r.container.querySelectorAll(".rt-event")].map((e) => e.querySelector(".flex-1")?.textContent);
  expect(words).toEqual(["Ann shared a picture of 2:30 by link"]);
  expect(r.container.textContent).not.toContain("switched transcription");
  await r.unmount();
});

test("on the stage before transcription starts, an earlier call's events do not show", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const own = { conversation_id: "conv_room", short_id: "jx7room", title: "Room agent", agent_type: "claude_code" };
  const rows = [
    { _id: "old-ev", user_id: "u-ann", user_name: "Ann Lee", text: "", at: START - 3_600_000, mine: false, agent: own, event: "agent_joined" },
    { _id: "old-off", user_id: "u-ann", user_name: "Ann Lee", text: "", at: START - 3_500_000, mine: false, agent: null, event: "transcribe_off" },
    { _id: "old", user_id: "u-ann", user_name: "Ann Lee", text: "see the notes before we start", at: START - 3_400_000, mine: false, agent: null },
  ];
  const r = await render(
    <RoomThread roomKey={ROOM} call={null} rows={rows as any} liveTranscriptId={null} surface="stage" seated />,
  );
  // No call anchors the log, so no came and went line reads as happening now;
  // the typed line stays, with no divider to set it apart from nothing.
  expect(r.container.querySelectorAll(".rt-event").length).toBe(0);
  expect(r.container.querySelector(".rt-line")?.textContent).toContain("see the notes before we start");
  expect(r.container.querySelector(".rt-divider")).toBeNull();
  await r.unmount();
});

test("before transcription starts, the moment the viewer joined leaves earlier chat out, and an event's time sits outside its sentence", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const own = { conversation_id: "conv_room", short_id: "jx7room", title: "Room agent", agent_type: "claude_code" };
  const rows = [
    // An earlier huddle in this room, six hours ago: two agents answering.
    { _id: "old", user_id: "u-ann", user_name: "Ann Lee", text: "see the notes before we start", at: START - 21_600_000, mine: false, agent: null },
    { _id: "old-a", user_id: "", user_name: "Room agent", text: "Reading them now.", at: START - 21_500_000, mine: false, agent: own },
    // Typed after the viewer joined this huddle, before anyone transcribed.
    { _id: "now", user_id: "u-me", user_name: "Ashot P", text: "hello again", at: START + 60_000, mine: true, agent: null },
  ];
  const r = await render(
    <RoomThread roomKey={ROOM} call={null} rows={rows as any} liveTranscriptId={null} surface="stage" seated sinceAt={START} />,
  );
  // An earlier huddle is another conversation, possibly between other
  // people: its lines are not this thread's.
  expect(r.container.querySelector(".rt-divider")).toBeNull();
  expect([...r.container.querySelectorAll(".rt-line")].map((l) => l.textContent)).toEqual([expect.stringContaining("hello again")]);
  await r.unmount();

  // With a call, the event's time is a flex child beside the sentence, not inside it.
  const ev = [{ _id: "e0", user_id: "u-me", user_name: "Ashot P", text: "", at: START + 100, mine: false, agent: own, event: "agent_joined" }];
  const r2 = await render(
    <RoomThread roomKey={ROOM} call={call()} rows={ev as any} liveTranscriptId="t1" surface="stage" seated />,
  );
  const row = r2.container.querySelector(".rt-event")!;
  expect(row.children.length).toBe(3);
  expect(row.children[2].classList.contains("rt-event-when")).toBe(true);
  expect(row.children[1].querySelector(".rt-event-when")).toBeNull();
  await r2.unmount();
});

test("after the call an agent's event reads in the past, and other calls' lines and events are gone", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const own = { conversation_id: "conv_room", short_id: "jx7room", title: "Room agent", agent_type: "claude_code" };
  const END = START + 120_000;
  const rows = [
    // An earlier call's event is that call's log, not this room's content.
    { _id: "old-ev", user_id: "u-ann", user_name: "Ann Lee", text: "", at: START - 3_600_000, mine: false, agent: own, event: "agent_joined" },
    { _id: "old", user_id: "u-ann", user_name: "Ann Lee", text: "see https://example.com/notes before we start", at: START - 3_500_000, mine: false, agent: null },
    { _id: "e0", user_id: "u-me", user_name: "Ashot P", text: "", at: START + 100, mine: false, agent: own, event: "agent_joined" },
    { _id: "mine", user_id: "u-me", user_name: "Ashot P", text: "the deck is at https://example.com/deck", at: START + 60_000, mine: true, agent: null },
    { _id: "e1", user_id: "u-me", user_name: "Ashot P", text: "", at: END - 100, mine: false, agent: null, event: "transcribe_off" },
    // The next call in this room: its events are its own, its typed line is "later".
    { _id: "next-ev", user_id: "u-me", user_name: "Ashot P", text: "", at: END + 180_000, mine: false, agent: own, event: "agent_joined" },
    { _id: "next", user_id: "u-ann", user_name: "Ann Lee", text: "picking this up again", at: END + 200_000, mine: false, agent: null },
  ];
  const r = await render(
    <RoomThread
      roomKey={ROOM}
      call={call({ status: "ended", ended_at: END })}
      rows={rows as any}
      liveTranscriptId={null}
      surface="page"
      seated={false}
    />,
  );
  // Past tense, and no present tense promise about what the agent does.
  expect(eventTexts(r.container)).toEqual(["Room agent was in the room", "You switched transcription off"]);
  // The call's page is this call: the room's earlier and later huddles'
  // lines are other conversations.
  expect(r.container.querySelector(".rt-divider")).toBeNull();
  expect([...r.container.querySelectorAll(".rt-line")].map((l) => l.textContent)).toEqual([expect.stringContaining("the deck is at")]);
  // Typed lines only, no spoken words: nothing a summary would cover, so no note about one.
  expect(r.container.querySelector(".rt-note")).toBeNull();
  // A link a person typed is a link, the same as one an agent wrote.
  const link = r.container.querySelector<HTMLAnchorElement>(".rt-line a");
  expect(link?.getAttribute("href")).toBe("https://example.com/deck");
  await r.unmount();
});

test("a line belongs to the huddle it was stamped with, not to the clock", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const rows = [
    // The previous huddle in this room: not this thread's, whatever its time.
    { _id: "prev", user_id: "u-ann", user_name: "Ann Lee", text: "the last call's link", at: START - 900_000, mine: false, agent: null, transcript_id: "t0" },
    // Typed in this huddle before its record started (a ring not yet
    // answered), claimed by the record when it did: this call's.
    { _id: "early", user_id: "u-me", user_name: "Ashot P", text: "joining in a sec", at: START - 30_000, mine: true, agent: null, transcript_id: "t1" },
    { _id: "now", user_id: "u-ann", user_name: "Ann Lee", text: "ok we are live", at: START + 5_000, mine: false, agent: null, transcript_id: "t1" },
  ];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call()} rows={rows as any} liveTranscriptId="t1" surface="stage" seated />,
  );
  expect(r.container.querySelector(".rt-divider")).toBeNull();
  expect([...r.container.querySelectorAll(".rt-line")].map((l) => l.textContent)).toEqual([
    expect.stringContaining("joining in a sec"),
    expect.stringContaining("ok we are live"),
  ]);
  await r.unmount();
});

test("a 1:1 lists its own earlier calls, not the group call held in the same room, and turns to the group's when a third person is seated", async () => {
  // The room Ann and I huddle in. Yesterday Bo was rung into it, so that call
  // ran under this 1:1's key with three people on it.
  const DM = "dm:u-ann:u-me";
  const past = (id: string, title: string, at: number, ids: string[], room = DM) => ({
    _id: id,
    short_id: id,
    room_key: room,
    status: "ended",
    started_at: at,
    ended_at: at + 600_000,
    title,
    participants: ids.map((p) => ({ id: p, name: p })),
    started_by: ids[0],
  });
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    liveRooms: [],
    callList: {
      g: past("g", "Group call with Bo", START - 86_400_000, ["u-me", "u-ann", "u-bo", "agent:conv_x"]),
      o: past("o", "Our last 1:1", START - 2 * 86_400_000, ["u-ann"]),
      t: past("t", "Three of us, elsewhere", START - 3 * 86_400_000, ["u-me", "u-ann", "u-bo"], "dm:u-ann:u-bo:u-me"),
      r: past("r", "My voice note", START - 3_600_000, ["u-me"], "rec:abcdef12-3456"),
    },
  } as any);
  const rows = [
    { _id: "g-line", user_id: "", user_name: "Clover", text: "Bo, the evals are on the board", at: START - 86_000_000, mine: false, agent: null, transcript_id: "g" },
  ];
  const two = [
    { id: "u-me", name: "Me Self" },
    { id: "u-ann", name: "Ann Lee" },
  ];
  const { MemoryRouter } = await import("react-router");
  const r = await render(
    <MemoryRouter>
      <RoomThread roomKey={DM} call={call()} rows={rows as any} liveTranscriptId="t1" surface="stage" seated people={two} />
    </MemoryRouter>,
  );
  const listed = () => [...r.container.querySelectorAll(".rt-earlier-title")].map((t) => t.textContent);
  // The group call is the three people's: neither its lines nor its row show in the 1:1.
  expect(r.container.textContent).not.toContain("the evals are on the board");
  expect(r.container.querySelector(".rt-divider")?.textContent).toBe("Earlier with Ann");
  expect(listed()).toEqual(["Our last 1:1"]);
  expect(r.container.querySelector<HTMLAnchorElement>(".rt-earlier-row")?.getAttribute("href")).toBe("/calls/o");
  // Bo is rung in: the list turns to the three people's calls, wherever they were held.
  await act(() =>
    root(r).render(
      <MemoryRouter>
        <RoomThread
          roomKey={DM}
          call={call()}
          rows={rows as any}
          liveTranscriptId="t1"
          surface="stage"
          seated
          people={[...two, { id: "u-bo", name: "Bo Diaz" }]}
        />
      </MemoryRouter>,
    ),
  );
  expect(r.container.querySelector(".rt-divider")?.textContent).toBe("Earlier with Ann · Bo");
  expect(listed()).toEqual(["Group call with Bo", "Three of us, elsewhere"]);
  await r.unmount();
});

test("a recording renders every passage open, whatever the page's stored density", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  window.localStorage.setItem("codecast.roomThread.words.page", "folded");
  const segments = [seg(0, "Ada", "first passage", 0), seg(1, "Ada", "second passage", 60_000)];
  const r = await render(
    <RoomThread
      roomKey="rec:5f0b7c1e-2a4d-4c8e-9b3a-1d2e3f4a5b6c"
      call={call({ status: "ended", segments })}
      rows={[]}
      liveTranscriptId={null}
      surface="page"
      seated={false}
    />,
  );
  window.localStorage.removeItem("codecast.roomThread.words.page");
  const heads = r.container.querySelectorAll<HTMLButtonElement>(".rt-passage-head");
  expect(heads.length).toBe(2);
  expect([...heads].map((h) => h.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
  expect(r.container.querySelectorAll(".rt-passage-body").length).toBe(2);
  // No density control on a recording: nothing to unfold with.
  expect(r.container.querySelector('[role="radiogroup"]')).toBeNull();
  await r.unmount();
});

test("an ended huddle with no lines says it has no transcript, and never that nobody spoke or that it was short", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const thread = (segments: unknown[]) => (
    <RoomThread
      roomKey="dm:u-me:u-ada"
      call={call({ status: "ended", ended_at: START + 2 * 3_600_000, summary_status: "skipped", segments })}
      rows={[]}
      liveTranscriptId={null}
      surface="page"
      seated={false}
    />
  );
  const r = await render(thread([]));
  expect(r.container.textContent).toContain("No transcript.");
  expect(r.container.textContent).not.toMatch(/Nothing was said|Too short/);
  await act(() => root(r).render(thread([seg(0, "Ada", "ship it", 0)])));
  expect(r.container.textContent).toContain("Too short to summarize.");
  expect(r.container.textContent).not.toContain("No transcript.");
  await r.unmount();
});

test("a folded passage shows its preview and opens on click", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  // Two passages split by a long silence; the call has ENDED so neither is
  // the live one that stays open by itself.
  const segments = [
    seg(0, "Ada", "we should ship the thread on Friday", 0),
    seg(1, "Bob", "agreed, after the review", 3000),
    seg(2, "Ada", "second passage starts here", 60_000),
    seg(3, "Bob", "and goes on", 63_000),
  ];
  const r = await render(
    <RoomThread
      roomKey={ROOM}
      call={call({ status: "ended", segments, summary: "Ship Friday. Review first.", action_items: ["Review the thread"] })}
      rows={[]}
      liveTranscriptId={null}
      surface="stage"
      seated={false}
    />,
  );
  const heads = r.container.querySelectorAll<HTMLButtonElement>(".rt-passage-head");
  expect(heads.length).toBe(2);
  expect(heads[0].getAttribute("aria-expanded")).toBe("false");
  expect(heads[0].querySelector(".rt-passage-who")?.textContent).toBe("Ada, Bob");
  // A huddle's head keeps the wall clock the typed and event rows use, so
  // the thread has one clock; the turn rows inside carry the offset.
  expect(heads[0].querySelector(".rt-when")?.textContent).toBe(`${fmtWallClock(START, START)} · 5s · 2 turns`);
  expect(heads[0].querySelector(".rt-passage-preview")?.textContent).toBe(
    "Ada: we should ship the thread on Friday · Bob: agreed, after the review",
  );
  expect(r.container.querySelector(".rt-passage-body")).toBeNull();
  await act(() => {
    heads[0].click();
  });
  const head = r.container.querySelector<HTMLButtonElement>(".rt-passage-head")!;
  expect(head.getAttribute("aria-expanded")).toBe("true");
  expect(head.querySelector(".rt-passage-preview")).toBeNull();
  const body = r.container.querySelector(".rt-passage-body")!;
  expect(body.textContent).toContain("we should ship the thread on Friday");
  expect(body.textContent).toContain("agreed, after the review");
  // The recap reads "Summary" after the call, one line closed.
  const recap = r.container.querySelector<HTMLButtonElement>(".rt-recap-head")!;
  expect(recap.textContent).toContain("Summary");
  expect(recap.querySelector(".rt-recap-line")?.textContent).toBe("Ship Friday.");
  await act(() => {
    recap.click();
  });
  expect(r.container.querySelector(".rt-recap-body")?.textContent).toContain("Review the thread");
  // The density control is a radiogroup with three positions, and the arrow
  // keys move the check the radio way: one tab stop, Right opens every word.
  const group = r.container.querySelector('[role="radiogroup"]')!;
  expect(group.querySelectorAll('[role="radio"]').length).toBe(3);
  const checked = group.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')!;
  expect(checked.getAttribute("aria-label")).toBe("Spoken words folded");
  expect([...group.querySelectorAll('[role="radio"]')].map((b) => b.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
  await act(() => {
    checked.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(group.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("aria-label")).toBe("Spoken words full");
  expect(r.container.querySelectorAll(".rt-passage-body").length).toBe(2);
  window.localStorage.removeItem("codecast.roomThread.words.stage");
  // After the call nothing can be added or switched.
  expect(r.container.querySelector(".rt-add")).toBeNull();
  expect(r.container.querySelector('[role="switch"]')).toBeNull();
  await r.unmount();
});

test("a passage of one turn has no head: its row carries the name and the clock", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  // An agent's reply between two short remarks splits the speech into two
  // passages of one turn each; a head over each would say the speaker and
  // the time twice and outweigh the words.
  const segments = [seg(0, "Ada", "meeting a person is a", 0), seg(1, "Bob", "joe.", 30_000)];
  const rows = [
    { _id: "a1", user_id: "", user_name: "Room agent", text: "Noted.", at: START + 10_000, mine: false, agent: { conversation_id: "conv_x", short_id: "jx7x", title: "Room agent", agent_type: "claude_code" } },
  ];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ status: "ended", segments })} rows={rows as any} liveTranscriptId={null} surface="stage" seated={false} />,
  );
  expect(r.container.querySelectorAll(".rt-passage").length).toBe(2);
  expect(r.container.querySelector(".rt-passage-head")).toBeNull();
  const bodies = r.container.querySelectorAll(".rt-passage-body");
  expect(bodies.length).toBe(2);
  expect(bodies[0].textContent).toContain("Ada");
  expect(bodies[0].textContent).toContain("meeting a person is a");
  // The folded density has nothing to fold here: the words stay open.
  expect(r.container.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("aria-label")).toBe("Spoken words folded");
  await r.unmount();
});

test("the composer names the one agent in the room", async () => {
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    liveRooms: [],
    sessions: { conv_other: { _id: "conv_other", title: "Team huddle", agent_type: "claude_code", agent_status: "working", updated_at: Date.now(), last_heartbeat: Date.now() } },
  } as any);
  const routes = [{ kind: "session", target: "conv_other", mode: "live", added_by: "u-me" }];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ routes })} rows={[]} liveTranscriptId="t1" surface="page" seated />,
  );
  // An agent in the room goes by its character, the name people say to
  // address it: the hash default here, since nobody chose one.
  const name = characterOf({ _id: "conv_other" }).name;
  expect(r.container.querySelector("textarea")?.getAttribute("placeholder")).toBe(`Message the room · ${name} hears you`);
  // The chip carries that name and breathes while the agent works; the foot
  // says so in words.
  expect(r.container.querySelector(".rt-chip")?.textContent).toContain(name);
  expect(r.container.querySelector(".rt-chip .ch-typing-dots")).not.toBeNull();
  expect(r.container.querySelector(".rt-working")?.textContent).toContain(`${name} is working`);
  // With an agent in and no words yet, the room is listening, not empty.
  expect(r.container.querySelector(".rt-empty")).toBeNull();
  expect(r.container.querySelector(".rt-note")?.textContent).toBe("Listening. Words show up here.");
  await r.unmount();
});

test("the header's Add opens the call's one list: teammates, roles and agents, less who is already in", async () => {
  let pick: any = null;
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    liveRooms: [],
    sessions: {},
    callOccupancy: { [ROOM]: [{ user_id: "u-in" }] },
    myCalls: { incoming: [], outgoing: [{ room_key: ROOM, status: "ringing", to_user: "u-ringing" }] },
    openPalette: (o: any) => void (pick = o.pick),
  } as any);
  const routes = [{ kind: "session", target: "conv_other", mode: "live", added_by: "u-me" }];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ routes })} rows={[]} liveTranscriptId="t1" surface="stage" seated />,
  );
  const add = r.container.querySelector<HTMLButtonElement>(".rt-add")!;
  expect(add.textContent?.trim()).toBe("Add");
  await act(() => add.click());
  expect(pick.kinds).toEqual(["person", "role", "session", "doc"]);
  expect([pick.roomKey, pick.exclude]).toEqual([ROOM, ["conv_other"]]);
  // A teammate is rung into this room; nothing is routed for them.
  pick.onPick({ kind: "person", id: "u-ann", label: "Ann" }, { query: "" });
  expect(rung).toEqual([[ROOM, ["u-ann"]]]);
  await r.unmount();
});

test("the header's Add offers the call's Scribe first while it is absent, from a seat in the call", async () => {
  let pick: any = null;
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [], sessions: {}, callOccupancy: {}, myCalls: { incoming: [], outgoing: [] }, openPalette: (o: any) => void (pick = o.pick) } as any);
  const extras = async (props: { seated: boolean }, live: any) => {
    scribeLive = live;
    pick = null;
    const routes = [{ kind: "session", target: "conv_other", mode: "live", added_by: "u-me" }];
    const r = await render(<RoomThread roomKey={ROOM} call={call({ routes })} rows={[]} liveTranscriptId="t1" surface="stage" seated={props.seated} />);
    await act(() => r.container.querySelector<HTMLButtonElement>(".rt-add")!.click());
    const keys = (pick.extras ?? []).map((x: any) => x.key);
    await r.unmount();
    return keys;
  };
  const absent = { transcript_id: "t1", team_id: "team1", routes: [], scribe_claim: null };
  expect((await extras({ seated: true }, absent))[0]).toBe("scribe");
  // Scribe already in the call: no row.
  const seatedScribe = { ...absent, routes: [{ kind: "session", target: "conv_scribe", added_by: "u-me", role: "scribe" }] };
  expect(await extras({ seated: true }, seatedScribe)).not.toContain("scribe");
  // Reading the call from outside it: nothing to invite from here.
  expect(await extras({ seated: false }, absent)).not.toContain("scribe");
  scribeLive = undefined;
});

test.each([[undefined, "No transcript."], ["pending", "Transcribing the recording."], ["failed", "The recording could not be transcribed."]])("an ended call whose recording is %p says: %s", async (transcribe_status, words) => {
  const r = await render(<RoomThread roomKey={ROOM} call={call({ status: "ended", segments: [], summary: null, transcribe_status, transcribe_error: "Why." })} rows={[]} liveTranscriptId={null} surface="page" />);
  expect([...r.container.querySelectorAll(".rt-note")].map((n) => n.textContent)).toEqual([words]);
  await r.unmount();
});

test("the pinned listening line stays while no words have arrived, whatever was typed earlier", async () => {
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    liveRooms: [],
    sessions: { conv_other: { _id: "conv_other", title: "Team huddle", agent_type: "claude_code", agent_status: "idle" } },
  } as any);
  const routes = [{ kind: "session", target: "conv_other", mode: "live", added_by: "u-me" }];
  const rows = [{ _id: "m1", user_id: "u-me", user_name: "Ashot P", text: "hello room", at: START + 100, mine: true, agent: null }];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ routes })} rows={rows as any} liveTranscriptId="t1" surface="stage" seated />,
  );
  // The line is about the silence since transcription started, not about
  // the room's history: a typed line from earlier does not say the room is
  // being listened to now.
  // On the stage the line is the first member of the controls' group at
  // the header's right, not a pinned paragraph under it, so it costs the
  // list no height; the switch beside it already says the room is live, so
  // it is short, with the long form on the title.
  const line = r.container.querySelector<HTMLElement>(".rt-head .rt-head-right .rt-listening")!;
  expect(line.textContent).toBe("No transcript yet");
  expect(line.getAttribute("title")).toBe("Listening. Words show up here.");
  expect(r.container.querySelector(".rt-note")).toBeNull();
  expect(r.container.querySelector(".rt-line")?.textContent).toContain("hello room");
  expect(r.container.querySelector('[role="switch"]')).not.toBeNull();
  await r.unmount();
});

test("the stage keeps the call's events after transcription is switched off", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const own = { conversation_id: "conv_room", short_id: "jx7room", title: "Room agent", agent_type: "claude_code" };
  const rows = [
    { _id: "e0", user_id: "u-me", user_name: "Ashot P", text: "", at: START + 100, mine: false, agent: own, event: "agent_joined" },
  ];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call()} rows={rows as any} liveTranscriptId="t1" surface="stage" seated />,
  );
  expect(eventTexts(r.container)).toEqual(["Room agent is in the room · it hears the room and answers here"]);
  // The stage hands the thread no call once nothing is live; the rows the
  // switch just wrote are still this call's story, read in the past.
  const after = [...rows, { _id: "e1", user_id: "u-me", user_name: "Ashot P", text: "", at: START + 5_000, mine: false, agent: null, event: "transcribe_off" }];
  await act(() => {
    root(r).render(<RoomThread roomKey={ROOM} call={null} rows={after as any} liveTranscriptId={null} surface="stage" seated />);
  });
  expect(eventTexts(r.container)).toEqual(["Room agent was in the room", "You switched transcription off"]);
  await r.unmount();
});

test("a page link on a line of its own is the page itself, in the rail at a height the rail can hold", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const rows = [
    { _id: "m1", user_id: "u-ann", user_name: "Ann Lee", text: "https://codecast.sh/a/abcdefgh12", at: START + 100, mine: false, agent: null },
  ];
  const rail = await render(
    <RoomThread roomKey={ROOM} call={call()} rows={rows as any} liveTranscriptId="t1" surface="stage" seated />,
  );
  expect(rail.container.querySelector(".rt-line iframe")).not.toBeNull();
  expect(rail.container.querySelector<HTMLElement>(".rt-line .page-embed__stage")?.style.height).toBe("280px");
  await rail.unmount();
  const page = await render(
    <RoomThread roomKey={ROOM} call={call()} rows={rows as any} liveTranscriptId="t1" surface="page" seated />,
  );
  expect(page.container.querySelector(".rt-line iframe")).not.toBeNull();
  await page.unmount();
});

test("the stage's placeholder names the agent in a few characters, and the chip and placeholder follow the character that lands later", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [], sessions: {} } as any);
  const routes = [{ kind: "session", target: "conv_other", mode: "live", added_by: "u-me" }];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ routes })} rows={[]} liveTranscriptId="t1" surface="stage" seated />,
  );
  // The session has not landed yet, so the room calls it a new agent; the
  // rail's placeholder is short enough for one line at the 272px rail.
  expect(r.container.querySelector("textarea")?.getAttribute("placeholder")).toBe("Message · new agent hears you");
  expect(r.container.querySelector(".rt-chip")?.textContent).toContain("new agent");
  await act(() => {
    useInboxStore.setState({
      sessions: { conv_other: { _id: "conv_other", title: "Team huddle", agent_type: "claude_code", agent_status: "idle" } },
    } as any);
  });
  const character = characterOf({ _id: "conv_other" }).name;
  expect(r.container.querySelector(".rt-chip")?.textContent).toContain(character);
  expect(r.container.querySelector("textarea")?.getAttribute("placeholder")).toBe(`Message · ${clip(character, 12)} hears you`);
  // A name somebody chose for the session is what the room calls it.
  await act(() => {
    useInboxStore.setState({
      sessions: { conv_other: { _id: "conv_other", title: "Team huddle", agent_type: "claude_code", agent_status: "idle", character_name: "Sage" } },
    } as any);
  });
  expect(r.container.querySelector(".rt-chip")?.textContent).toContain("Sage");
  await r.unmount();
});

test("the recap's closed line is the first sentence, decimals included", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const r = await render(
    <RoomThread
      roomKey={ROOM}
      call={call({ status: "ended", summary: "We raised 3.5 million. Then the plan changed.", segments: [seg(0, "Ada", "we raised it", 0)] })}
      rows={[]}
      liveTranscriptId={null}
      surface="page"
      seated={false}
    />,
  );
  expect(r.container.querySelector(".rt-recap-line")?.textContent).toBe("We raised 3.5 million.");
  // With nothing but the density control to show, the page's header is quiet.
  expect(r.container.querySelector(".rt-head")?.classList.contains("rt-head-quiet")).toBe(true);
  await r.unmount();
  // No spoken words, nothing for the density control to act on: no header at all.
  const bare = await render(
    <RoomThread roomKey={ROOM} call={call({ status: "ended" })} rows={[]} liveTranscriptId={null} surface="page" seated={false} />,
  );
  expect(bare.container.querySelector(".rt-head")).toBeNull();
  await bare.unmount();
});

test("an agent's chip carries its video avatar switch where the team has faces, and flipping it asks the server", async () => {
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    liveRooms: [],
    sessions: {},
    teams: [{ _id: "team1", name: "Team", features: { agent_faces: true } }],
  } as any);
  const routes = [{ kind: "session", target: "conv_other", mode: "live", added_by: "u-me", face: false }];
  const r = await render(
    <RoomThread roomKey={ROOM} call={call({ routes, team_id: "team1" })} rows={[]} liveTranscriptId="t1" surface="stage" seated />,
  );
  const toggle = r.container.querySelector<HTMLButtonElement>(".rt-chip button[aria-pressed]");
  expect(toggle?.getAttribute("aria-pressed")).toBe("false");
  // The switch is a store action: its dispatch carries the flip to the server.
  const dispatched: unknown[] = [];
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: unknown[]) => void dispatched.push([action, args]));
  await act(async () => toggle!.click());
  expect(dispatched).toEqual([["setCallAgentFace", ["t1", "conv_other", true]]]);
  await r.unmount();

  useInboxStore.setState({ teams: [{ _id: "team1", name: "Team", features: {} }] } as any);
  const off = await render(
    <RoomThread roomKey={ROOM} call={call({ routes, team_id: "team1" })} rows={[]} liveTranscriptId="t1" surface="stage" seated />,
  );
  expect(off.container.querySelector(".rt-chip button[aria-pressed]")).toBeNull();
  await off.unmount();
});

test("a clipboard that refuses never shows the copied check", async () => {
  const origClipboard = (navigator as any).clipboard;
  const origExec = (document as any).execCommand;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("refused")) } });
  (document as any).execCommand = () => false;
  const notes = {
    brief: "b", overview: "o", decisions: [], open_questions: [], disagreements: [], facts: [],
    topics: [{ title: "Infra pain", gist: "Deploys are blocked.", points: [], from: 0, to: 0 }],
  };
  const r = await render(<RecapFullNotes notes={notes} segments={[seg(0, "Ashot", "first line", 0)]} callId="cl-294" focus="topic-0" />);
  try {
    for (const label of ["Copy this section", "Copy a link to this section"]) {
      const btn = r.container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
      await act(async () => {
        btn.click();
        await new Promise((res) => setTimeout(res, 10));
      });
      expect(btn.title).toBe(label);
      expect(btn.querySelector(".lucide-check")).toBeNull();
    }
  } finally {
    if (origClipboard === undefined) delete (navigator as any).clipboard;
    else Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
    (document as any).execCommand = origExec;
    await r.unmount();
  }
});

test("a topic link opens both recap and full notes, flashes the section, and copies text and link", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const copied: string[] = [];
  const origClipboard = (navigator as any).clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
  const notes = {
    brief: "Infra and prompting.",
    overview: "Overview text.",
    topics: [
      { title: "Infra pain", gist: "Deploys are blocked.", points: ["Limits hit"], from: 0, to: 1 },
      { title: "Prompting agents", gist: "Be more persistent.", points: ["Bake it into prompts"], from: 2, to: 3 },
    ],
    decisions: [],
    open_questions: [],
    disagreements: [],
    facts: [],
  };
  const r = await render(
    <RoomThread
      roomKey={ROOM}
      call={call({
        short_id: "cl-294",
        status: "ended",
        summary: "Infra and prompting summary.",
        segments: [
          seg(0, "Ashot", "first line", 60_000),
          seg(1, "Ashot", "second line", 120_000),
          seg(2, "Cam", "third line", 225_000),
          seg(3, "Cam", "fourth line", 300_000),
        ],
        notes,
      })}
      rows={[]}
      liveTranscriptId={null}
      surface="page"
      seated={false}
      focus={{ kind: "topic", index: 1 }}
    />,
  );
  try {
    const topicEl = r.container.querySelector<HTMLElement>('[data-call-anchor="topic-1"]');
    expect(topicEl).not.toBeNull();
    // Wait past the 60ms landing timer so the flash applies.
    await new Promise((res) => setTimeout(res, 90));
    expect(topicEl!.classList.contains("cc-msg-flash")).toBe(true);

    const copyBtn = topicEl!.querySelector<HTMLButtonElement>('button[aria-label="Copy this section"]');
    const linkBtn = topicEl!.querySelector<HTMLElement>('[aria-label="Copy a link to this section"]');
    expect(copyBtn).not.toBeNull();
    expect(linkBtn).not.toBeNull();

    await act(async () => copyBtn!.click());
    await act(async () => linkBtn!.click());
    expect(copied[0]).toBe("### Prompting agents (3:45–5:02)\n\nBe more persistent.\n\n- Bake it into prompts");
    expect(copied[1]).toContain("/calls/cl-294?part=topic-2");
    expect(copyBtn!.title).toBe("Section copied");
    expect(linkBtn!.title).toBe("Link copied");
  } finally {
    if (origClipboard === undefined) delete (navigator as any).clipboard;
    else Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
    await r.unmount();
  }
});
