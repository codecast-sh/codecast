import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { paletteSessionPool } from "../paletteRecents";
import { sessionActivityAt } from "../sessionActivityAt";

// eg-7115, eg-6346: a session without a valid `updated_at` threw "Invalid time
// value" while Cmd+K drew it, and the whole palette failed to open.
const id = (c: string) => c.repeat(32);
const ME = id("m");
const OWN = id("a");
const AT = 1_790_000_000_000;

const row = (fields: Record<string, unknown> = {}) => ({
  _id: OWN, session_id: "s-a", title: "A session", user_id: ME, agent_type: "claude_code",
  message_count: 3, is_idle: true, has_pending: false, started_at: AT - 5_000, updated_at: AT, ...fields,
});
const store = () => useInboxStore.getState() as any;
const pool = (server?: any[]) => paletteSessionPool(store(), server) as any[];
const timeOf = (rows: any[]) => rows.find((r) => r._id === OWN)?.updated_at;
const settle = () => new Promise((r) => setTimeout(r, 20));

const owner = {};
beforeEach(() => {
  useInboxStore.setState({
    sessions: {}, conversations: {}, sessionIndex: {}, favorites: [], pending: {}, currentUser: { _id: ME }, currentSessionId: null,
  } as never);
  store()._setDispatch(async () => { throw new Error("Uncaught Error: no"); }, { owner });
});
afterEach(() => store()._clearDispatch(owner));

describe("a session whose write the server refused", () => {
  beforeEach(async () => {
    useInboxStore.setState({ sessions: { [OWN]: row() }, conversations: { [OWN]: { _id: OWN } } } as never);
    store().renameSession(OWN, "Renamed");
    await settle();
    // The engine takes the row's version away with the refused value.
    expect(store().sessions[OWN].title).toBe("A session");
    expect(store().sessions[OWN].updated_at).toBeUndefined();
  });

  it("keeps a time in the palette, from the row itself", () => {
    expect(timeOf(pool())).toBe(AT - 5_000);
  });

  it("takes the time of the server's recents, then of the session index", () => {
    useInboxStore.setState({ sessionIndex: { [OWN]: { _id: OWN, title: "A session", updated_at: AT - 10 } } } as never);
    expect(timeOf(pool())).toBe(AT - 10);
    expect(timeOf(pool([row({ updated_at: AT - 1 })]))).toBe(AT - 1);
  });

  it("hands back the same row while nothing changed", () => {
    const first = pool().find((r) => r._id === OWN);
    useInboxStore.setState({ sessions: { ...store().sessions, [id("b")]: row({ _id: id("b") }) } } as never);
    expect(pool().find((r) => r._id === OWN)).toBe(first);
  });
});

it("a live row with an empty time does not hide the server's", () => {
  useInboxStore.setState({ sessions: { [OWN]: row({ updated_at: null }) } } as never);
  expect(timeOf(pool([row({ updated_at: AT - 1 })]))).toBe(AT - 1);
});

describe("a session just made a favorite", () => {
  beforeEach(() => store()._setDispatch(async () => null, { owner }));

  it("carries the session's time, title and count when its conversation was never opened", () => {
    useInboxStore.setState({ sessions: { [OWN]: row() } } as never);
    store().toggleFavorite(OWN);
    expect(store().favorites).toEqual([
      expect.objectContaining({ _id: OWN, title: "A session", session_id: "s-a", updated_at: AT, message_count: 3, agent_type: "claude_code" }),
    ]);
  });

  it("keeps them through a favorites push that predates the toggle", () => {
    useInboxStore.setState({ sessions: { [OWN]: row() }, conversations: { [OWN]: { _id: OWN } } } as never);
    store().toggleFavorite(OWN);
    store().syncTable("favorites", []);
    expect(store().favorites[0]).toMatchObject({ _id: OWN, updated_at: AT });
  });
});

it("a row no source has a time for says so", () => {
  for (const updated_at of [undefined, null, Number.NaN, 0, Infinity]) expect(sessionActivityAt({ updated_at } as never)).toBeUndefined();
});
