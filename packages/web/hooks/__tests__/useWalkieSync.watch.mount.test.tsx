// What the walkie is told while its list of watched DMs changes under a voice
// that is playing (ct-116041).
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { getFunctionName } from "convex/server";
import { dmKeyFor, MAX_VOICE_WATCH_ROOMS, sessionDmKeyFor } from "@codecast/shared/chat";
import { mount } from "../../components/faces/__tests__/faceRowHarness";
import { useInboxStore } from "../../store/inboxStore";
import { withTeamRoster } from "../../test-helpers/teamRoster";

const real = {
  convex: { ...(await import("convex/react")) },
  query: { ...(await import("../useQueryNoThrow")) },
  door: { ...(await import("../../lib/calls/walkieDoor")) },
  walkie: { ...(await import("../../lib/calls/walkie")) },
};
afterAll(() => {
  mock.module("convex/react", () => real.convex);
  mock.module("../useQueryNoThrow", () => real.query);
  mock.module("../../lib/calls/walkieDoor", () => real.door);
  mock.module("../../lib/calls/walkie", () => real.walkie);
});

mock.module("convex/react", () => ({ ...real.convex, useConvex: () => ({}), useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));
const door = { atMachine: true, leader: true };
mock.module("../../lib/calls/walkieDoor", () => ({ ...real.door, machineDoorNow: () => door, subscribeMachineDoor: () => () => {} }));

// The server: an answer per watched list, and none until the test gives one.
const asked: string[][] = [];
let answers = new Map<string, any[]>();
let refused: Error | undefined;
mock.module("../useQueryNoThrow", () => ({
  ...real.query,
  useQueryNoThrow: (query: any, args: any) => {
    if (!getFunctionName(query).endsWith("listLiveVoiceBursts") || args === "skip") return { data: undefined, error: undefined, retry() {} };
    const key = args.channel_ids.join("|");
    if (asked.at(-1)?.join("|") !== key) asked.push(args.channel_ids);
    return { data: refused ? undefined : answers.get(key), error: refused, retry() {} };
  },
}));

// The engine: what it was told, and the status it publishes back.
let told: string[][] = [];
const idle = { ...real.walkie.getWalkieStatus(), incoming: null, liveRoom: null };
let status: any = idle;
const subs = new Set<() => void>();
const publish = (next: any) => { status = next; for (const cb of subs) cb(); };
mock.module("../../lib/calls/walkie", () => ({
  ...real.walkie,
  bindWalkie: () => {},
  refreshWalkie: () => {},
  observeWalkie: (r: any) => told.push(r.bursts.map((b: any) => b.messageId)),
  getWalkieStatus: () => status,
  subscribeWalkie: (cb: () => void) => { subs.add(cb); return () => subs.delete(cb); },
}));
const { useWalkieSync } = await import("../useWalkieSync");
function Ear() {
  useWalkieSync();
  return null;
}

const ROOM = "dm:me:sam";
const burst = { message_id: "m1", channel_id: "sam", user_id: "sam", room_key: ROOM, created_at: Date.now() };
type Dm = { id: string; at: number; key: string };
const sam: Dm = { id: "sam", at: 1, key: dmKeyFor("t", ["me", "sam"]) };
const session = (i: number): Dm => ({ id: `s${100 + i}`, at: 100 + i, key: sessionDmKeyFor("t", ["me", "x"], `c${i}`) });
const person = (i: number): Dm => ({ id: `p${100 + i}`, at: 100 + i, key: dmKeyFor("t", ["me", `p${i}`]) });
const upTo = (n: number, make: (i: number) => Dm) => Array.from({ length: n }, (_, i) => make(i));
const seed = (dms: Dm[]) =>
  act(async () => {
    useInboxStore.setState({
      ...withTeamRoster(["me", "sam"].map((_id) => ({ _id, name: _id }))),
      currentUser: { _id: "me", name: "Me" },
      callConfig: { enabled: true },
      chatRail: dms.map((d) => ({ channel_id: d.id, sort_at: d.at })),
      chatChannels: Object.fromEntries(dms.map((d) => [d.id, { _id: d.id, kind: "dm", dm_key: d.key }])),
    } as any);
  });
const hearing = () => ({ ...idle, incoming: { channelId: "sam", messageId: "m1", roomKey: ROOM, fromUserId: "sam", fromName: "Sam", createdAt: burst.created_at }, liveRoom: { key: ROOM, mode: "listen", since: 1 } });
const answer = (rows: any[]) => answers.set(asked.at(-1)!.join("|"), rows);
let redraws = 0;

async function listening(dms: Dm[]) {
  await seed(dms);
  await mount(<Ear />);
  answer([burst]);
  await act(async () => publish({ ...idle }));
  expect(told.at(-1)).toEqual(["m1"]);
  await act(async () => publish(hearing()));
  told = [];
}
/** The next render with whatever the server now answers. */
const settle = () => act(async () => publish({ ...status, redraw: ++redraws }));

beforeEach(() => {
  asked.length = 0;
  answers = new Map();
  told = [];
  refused = undefined;
  status = idle;
});

test("a line in an unwatched DM re-subscribes, and the voice playing is not reported over", async () => {
  const sessions = upTo(MAX_VOICE_WATCH_ROOMS + 5, session);
  await listening([sam, ...sessions]);
  const before = asked.length;
  await seed([sam, { ...sessions[0], at: 999 }, ...sessions.slice(1)]);
  expect(asked.length).toBe(before + 1);
  expect(told.filter((t) => t.length === 0)).toEqual([]);
  // The new list's own answer rules once it lands: the key came up.
  answer([]);
  await settle();
  expect(told.at(-1)).toEqual([]);
});

test("the DM being heard, or held after a voice, keeps its place as other people write", async () => {
  // Sam's DM is the quietest of exactly as many people's as the server watches.
  const people = upTo(MAX_VOICE_WATCH_ROOMS, person);
  await listening([sam, ...people.slice(1)]);
  await seed([sam, ...people]);
  expect(asked.at(-1)).toContain("sam");
  await act(async () => publish({ ...status, incoming: null }));
  expect(asked.at(-1)).toContain("sam");
  // The seat is handed back, and the room takes its turn like any other.
  await act(async () => publish({ ...idle }));
  expect(asked.at(-1)).not.toContain("sam");
});

test("a refused watch ends the voice", async () => {
  await listening([sam]);
  refused = new Error("Server Error");
  await settle();
  expect(told.at(-1)).toEqual([]);
});

test("calls switching off ends the voice", async () => {
  await listening([sam]);
  await act(async () => useInboxStore.setState({ callConfig: { enabled: false } } as any));
  expect(told.at(-1)).toEqual([]);
});
