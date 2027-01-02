import { entityQueryArgs } from "./entityReads";
import { describe, expect, it, test } from "bun:test";
import { isForeignSession, opensAsOwn, entityTypeInStore, findEntityInStore, heldSessionTitle, derivePeople, feedActorId, sessionOwnsTask, taskOwnerOf } from "./liveEntities";

// Regression for "dismiss doesn't stick on a session assigned to me": the
// resolver ignored the owner signals, so hideSessionInDraft treated an
// assigned session (run by a teammate, routed to my inbox via session_owners)
// as foreign — dismiss degraded to delete-my-local-copy with no server write,
// and the live inbox subscription re-delivered the row seconds later.
describe("opensAsOwn", () => {
  test("a teammate's session is not the viewer's while the server's verdict is missing", () => {
    expect(opensAsOwn({ user_id: "mate" }, "me")).toBe(false);
    expect(opensAsOwn({ user_id: "me" }, "me")).toBe(true);
    expect(opensAsOwn({ user_id: "mate", owned_by_me: true }, "me")).toBe(true);
    expect(opensAsOwn({ user_id: "mate", owner_user_id: "me" }, "me")).toBe(true);
  });
  test("the server's verdict wins, and a session with no known owner is the viewer's", () => {
    expect(opensAsOwn({ user_id: "mate", is_own: true }, "me")).toBe(true);
    expect(opensAsOwn({ user_id: "me", is_own: false }, "me")).toBe(false);
    expect(opensAsOwn({}, "me")).toBe(true);
    expect(opensAsOwn({ user_id: "mate" }, null)).toBe(true);
  });
});

describe("isForeignSession", () => {
  const ME = "users_me";
  const OTHER = "users_other";

  it("a teammate's session with no ownership signal is foreign", () => {
    expect(isForeignSession({ user_id: OTHER }, undefined, ME)).toBe(true);
  });

  it("owned_by_me makes a teammate-run session mine to triage", () => {
    expect(isForeignSession({ user_id: OTHER, owned_by_me: true }, undefined, ME)).toBe(false);
  });

  it("owner_user_id matching me makes it mine", () => {
    expect(isForeignSession({ user_id: OTHER, owner_user_id: ME }, undefined, ME)).toBe(false);
  });

  it("owned_by_me outranks a stale is_own:false meta from a pre-assignment view", () => {
    expect(
      isForeignSession({ user_id: OTHER, owned_by_me: true }, { is_own: false }, ME),
    ).toBe(false);
  });

  it("is_own:false without any owner signal stays foreign", () => {
    expect(isForeignSession({ user_id: OTHER }, { is_own: false }, ME)).toBe(true);
  });

  it("is_own:true is definitive", () => {
    expect(isForeignSession({ user_id: OTHER }, { is_own: true }, ME)).toBe(false);
  });

  it("someone else's owner_user_id does not make it mine", () => {
    expect(isForeignSession({ user_id: OTHER, owner_user_id: OTHER }, undefined, ME)).toBe(true);
  });

  it("my own session is never foreign", () => {
    expect(isForeignSession({ user_id: ME }, undefined, ME)).toBe(false);
  });

  it("a session I run that is assigned to someone else is foreign", () => {
    expect(isForeignSession({ user_id: ME, owner_user_id: OTHER }, undefined, ME)).toBe(true);
    expect(
      isForeignSession({ user_id: ME, owner_user_id: OTHER }, { is_own: true }, ME),
    ).toBe(true);
  });

  it("a co-owner still sees a session another person primarily owns", () => {
    expect(
      isForeignSession({ user_id: ME, owner_user_id: OTHER, owned_by_me: true }, undefined, ME),
    ).toBe(false);
  });

  it("thin row with no signals: author_name is the last-resort foreign marker", () => {
    expect(isForeignSession({ author_name: "Samvit" }, undefined, ME)).toBe(true);
    expect(isForeignSession({}, undefined, ME)).toBe(false);
  });
});

// A reference pill (EntityIdPill) shows the object's TITLE. Waiting for the
// Convex round-trip to learn it means every task mention in a conversation
// visibly flips from "ct-38940" to its name on mount. The client normally knows
// the answer already, so the pill seeds itself from the store — this is what it
// has to find.
describe("findEntityInStore", () => {
  const TASK = { _id: "kx1", short_id: "ct-38940", title: "Engine-tick timeouts", status: "in_progress" };
  const OTHER_TEAM_TASK = { _id: "kx2", short_id: "ct-777", title: "Outreach copy", status: "open" };
  const PLAN = { _id: "mx1", short_id: "pl-88", title: "Billing migration", status: "active" };
  const CONV = { _id: "jx7c6zkfhz63vxwbaarvcmrg9h8ca720", short_id: "jx7c6zk", title: "Fork flicker" };

  const state = {
    tasks: { kx1: TASK },
    plans: { mx1: PLAN },
    docs: {},
    projects: {},
    conversations: { [CONV._id]: CONV },
    sessions: {},
    // Cross-team snapshots: the reason a reference to another workspace's task
    // still reads as a name.
    mentionIndex: { tasks: { kx2: OTHER_TEAM_TASK }, plans: {}, docs: {} },
  };

  it("finds a task by short id and by Convex id", () => {
    expect(findEntityInStore(state, "task", "ct-38940")?.title).toBe("Engine-tick timeouts");
    expect(findEntityInStore(state, "task", "kx1")?.title).toBe("Engine-tick timeouts");
  });

  it("is case-insensitive on short ids", () => {
    expect(findEntityInStore(state, "task", "CT-38940")?.title).toBe("Engine-tick timeouts");
  });

  it("short-id indexing ignores inherited rows and keeps the last own duplicate", () => {
    const first = { ...TASK, _id: "first" };
    const last = { ...TASK, _id: "last" };
    const inherited = { _id: "inherited", short_id: "ct-999" };
    const tasks = Object.assign(Object.create({ inherited }), { first, last });
    expect(findEntityInStore({ tasks }, "task", TASK.short_id)).toBe(last);
    expect(findEntityInStore({ tasks }, "task", inherited.short_id)).toBeUndefined();
  });

  it("falls back to the cross-team mention index", () => {
    // ct-777 belongs to another workspace, so it is not in `tasks` — but the
    // mention index carries it, which is exactly what that index is for.
    expect(findEntityInStore(state, "task", "ct-777")?.title).toBe("Outreach copy");
  });

  it("finds a plan", () => {
    expect(findEntityInStore(state, "plan", "pl-88")?.title).toBe("Billing migration");
  });

  it("finds a session by its 7-char short id, and by its full id", () => {
    expect(findEntityInStore(state, "session", "jx7c6zk")?.title).toBe("Fork flicker");
    expect(findEntityInStore(state, "session", CONV._id)?.title).toBe("Fork flicker");
  });

  // A reply named `jx79dqhp` and its card opened `jx79dqh5`, another session
  // with the same seven characters: the eighth was cut before the lookup.
  it("tells sessions that share a short id apart by the longer prefix", () => {
    const TWIN = { _id: "jx7c6zk" + "0".repeat(25), short_id: "jx7c6zk", title: "Twin" };
    const shared = { ...state, sessions: { [TWIN._id]: TWIN } };
    expect(findEntityInStore(shared, "session", "jx7c6zkf")?.title).toBe("Fork flicker");
    expect(findEntityInStore(shared, "session", "jx7c6zk0")?.title).toBe("Twin");
    expect(findEntityInStore(shared, "session", "jx7c6zk")).toBeUndefined();
    // The one meant is not held: the server answers, never its twin.
    expect(findEntityInStore(state, "session", "jx7c6zk0")).toBeUndefined();
    expect(entityQueryArgs("session", "JX7C6ZKF")).toEqual({ short_id: "jx7c6zkf" });
    expect(entityQueryArgs("session", CONV._id)).toEqual({ id: CONV._id });
  });

  it("returns undefined for an object the client has never seen", () => {
    expect(findEntityInStore(state, "task", "ct-99999")).toBeUndefined();
    // Triggers are not a store collection — they always wait for the server.
    expect(findEntityInStore(state, "trigger", "tr-42")).toBeUndefined();
  });

  it("survives a missing or empty state without throwing", () => {
    expect(findEntityInStore(null, "task", "ct-1")).toBeUndefined();
    expect(findEntityInStore({}, "task", "ct-1")).toBeUndefined();
    expect(findEntityInStore(state, "task", "")).toBeUndefined();
  });

  it("reuses one index per collection version, and rebuilds when it changes", () => {
    // The index is memoized on the collection's identity. A pill must not
    // rescan thousands of rows, but it must also never serve a stale answer
    // after the collection is replaced.
    expect(findEntityInStore(state, "task", "ct-38940")?.status).toBe("in_progress");
    const moved = { ...state, tasks: { kx1: { ...TASK, status: "done" } } };
    expect(findEntityInStore(moved, "task", "ct-38940")?.status).toBe("done");
  });
});

// Regression for Meadowlark's "Chief 19" (2026-09-23): a role's standing
// session is run by a human host (user_id) and rendered as the bot
// (acting_user_id), and the server stamps author_name with the bot's name for
// that one row. Keying people by user_id filed the seat under the host and,
// because the seat was the host's newest row, labeled the host "Chief" with
// every one of their own sessions counted under the bot.
describe("derivePeople", () => {
  const HOST = "users_alex";
  const BOT = "users_head";
  const rows = [
    { user_id: HOST, acting_user_id: BOT, author_name: "Head of People", author_avatar: null },
    { user_id: HOST, author_name: "Alexander Green", author_avatar: "a.png" },
    { user_id: HOST, author_name: "Alexander Green", author_avatar: "a.png" },
    { user_id: "users_dana", author_name: "Dana Cole", author_avatar: null },
  ];

  it("gives the bot its own pill and keeps the host's name and count", () => {
    expect(derivePeople(rows)).toEqual([
      { id: HOST, name: "Alexander Green", image: "a.png", sessions: 2, isRole: false },
      { id: BOT, name: "Head of People", image: null, sessions: 1, isRole: true },
      { id: "users_dana", name: "Dana Cole", image: null, sessions: 1, isRole: false },
    ]);
  });

  it("feedActorId is the bot for a seat row and the runner otherwise", () => {
    expect(feedActorId(rows[0])).toBe(BOT);
    expect(feedActorId(rows[1])).toBe(HOST);
    expect(feedActorId({ user_id: "" })).toBeUndefined();
  });
});

describe("heldSessionTitle", () => {
  const ID = "jx7c6zkfhz63vxwbaarvcmrg9h8ca720";
  const TWIN = "jx7c6zk" + "0".repeat(25);

  // Synced session rows carry no short_id field: all 3,652 in one real store.
  it("names a session by the start of its id when the row has no short_id", () => {
    const sessions = { [ID]: { _id: ID, title: "Fork flicker" } };
    expect(heldSessionTitle({ sessions }, "JX7C6ZK")).toBe("Fork flicker");
    // A deep link seeds a titleless conversation row beside the session row.
    expect(heldSessionTitle({ sessions, conversations: { [ID]: { _id: ID, is_own: true } } }, "jx7c6zk")).toBe("Fork flicker");
  });

  it("says nothing when two held sessions share the short id, and a longer one tells them apart", () => {
    const shared = { sessions: { [ID]: { title: "Fork flicker" } }, conversations: { [TWIN]: { title: "Twin" } } };
    expect(heldSessionTitle(shared, "jx7c6zk")).toBeUndefined();
    expect(heldSessionTitle(shared, "jx7c6zkf")).toBe("Fork flicker");
    expect(heldSessionTitle(shared, "jx7c6zk0")).toBe("Twin");
  });

  it("says nothing for a session the store does not hold, or a reference of another kind", () => {
    expect(heldSessionTitle({ sessions: {} }, "jx7c6zk")).toBeUndefined();
    expect(heldSessionTitle(null, "jx7c6zk")).toBeUndefined();
    expect(heldSessionTitle({ sessions: { [ID]: { title: "x" } } }, "ct-1")).toBeUndefined();
  });
});

describe("a task's one owning session", () => {
  const linked = [{ _id: "a", is_owner: true }, { _id: "b" }];

  test("the live session row decides: its active_task names the task", () => {
    const sessions = { a: { active_task: { _id: "other" } }, b: { active_task: { _id: "t1" } } };
    expect(taskOwnerOf(linked, sessions, "t1")?._id).toBe("b");
    expect(sessionOwnsTask(linked[0], sessions.a, "t1")).toBe(false);
  });

  test("the snapshot flag stands in only for a session the store does not hold", () => {
    expect(taskOwnerOf(linked, {}, "t1")?._id).toBe("a");
    expect(taskOwnerOf([{ _id: "b" }], {}, "t1")).toBeNull();
  });
});

describe("a code change in the store", () => {
  const row = (updated_at: number, title: string) => ({ _id: "c1", short_id: "chg-7", title, updated_at });
  const state = (list: any, detail: any) => ({ codeChanges: list ? { c1: list } : {}, codeChangeDetails: detail ? { c1: detail } : {} });

  test("resolves by chg-N and by Convex id", () => {
    expect(findEntityInStore(state(row(1, "Fix it"), null), "change", "CHG-7")?.title).toBe("Fix it");
    expect(findEntityInStore(state(row(1, "Fix it"), null), "change", "c1")?.title).toBe("Fix it");
    expect(entityTypeInStore(state(row(1, "Fix it"), null), "c1")).toBe("change");
    expect(findEntityInStore({}, "change", "chg-7")).toBeUndefined();
  });

  test("its own read lays on what only that read returns, and the record keeps its words", () => {
    const found: any = findEntityInStore(state(row(2, "Renamed"), { _id: "c1", short_id: "chg-7", owner: "Dana" }), "change", "chg-7");
    expect([found.title, found.owner]).toEqual(["Renamed", "Dana"]);
  });
});
