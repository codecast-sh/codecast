import { describe, expect, test } from "bun:test";
import { waitTimeout, feedToSessions, parseUntilStates, pendingWords, settleRows, untilReached, SETTLED_STATES } from "./sessionsUntil";

// Agents waited on workers with `cast sessions <id> -w --json | tail`, which
// never returns (10 minute tool timeouts), or with sleep loops. --until exits
// once every watched session settles.
describe("parseUntilStates", () => {
  test("settled is every state but working, and is the default", () => {
    expect([...parseUntilStates(undefined)].sort()).toEqual([...SETTLED_STATES].sort());
    expect(parseUntilStates(true).has("working")).toBe(false);
    expect([...parseUntilStates("settled")].sort()).toEqual([...SETTLED_STATES].sort());
  });
  test("takes either spelling and refuses non-states", () => {
    expect([...parseUntilStates("needs-input,dormant")]).toEqual(["needs_input", "dormant"]);
    expect(() => parseUntilStates("pinned")).toThrow("--until takes settled or work states");
    expect(() => parseUntilStates("finished")).toThrow("'finished' is not one");
    expect(() => parseUntilStates(",")).toThrow("at least one");
  });
});

test("waitTimeout takes plain seconds beside durations, and refuses anything else", () => {
  expect(waitTimeout(undefined)).toEqual({ ms: 540_000, words: "9m" });
  expect(waitTimeout("45")).toEqual({ ms: 45_000, words: "45s" });
  expect(waitTimeout("2h30m").ms).toBe(9_000_000);
  expect(() => waitTimeout("soon")).toThrow("is not a duration");
  expect(() => waitTimeout("0")).toThrow("must be positive");
});

describe("untilReached (-w --until)", () => {
  test("stops only when every watched session is in a target state", () => {
    const settled = parseUntilStates("settled");
    expect(untilReached(settled, {}, false)).toBe(false);
    expect(untilReached(settled, { a: { state: "done" }, b: { state: "working" } }, true)).toBe(false);
    expect(untilReached(settled, { a: { state: "done" }, b: { state: "needs_input" } }, true)).toBe(true);
    // Every watched session left the set (killed, dismissed): nothing holds it open.
    expect(untilReached(settled, {}, true)).toBe(true);
  });

  test("waiting for done stops on a session that pinned done and files dormant under a park", () => {
    const done = parseUntilStates("done");
    expect(untilReached(done, { a: { state: "dormant", pin: "done" } }, true)).toBe(true);
    expect(untilReached(done, { a: { state: "dormant", pin: "dormant" } }, true)).toBe(false);
  });
});

describe("settleRows", () => {
  const wanted = parseUntilStates("done,needs-input");
  test("reports each watched session once, as it reaches a wanted state", () => {
    const watched = new Set(["jx7aaaa1", "jx7bbbb1"]);
    const settled = new Set<string>();
    const first = settleRows([
      { id: "jx7aaaa1", work_state: "working", title: "A" },
      { id: "jx7bbbb1", work_state: "done", title: "B", thread_state: "Shipped the fix\nStatus: done" },
      { id: "jx7cccc1", work_state: "done", title: "not watched" },
    ], watched, settled, wanted);
    expect(first).toEqual([{ id: "jx7bbbb1", short_id: "jx7bbbb", title: "B", to: "done", thread_state: "Shipped the fix" }]);
    const again = settleRows([{ id: "jx7aaaa1", work_state: "needs_input" }, { id: "jx7bbbb1", work_state: "done" }], watched, settled, wanted);
    expect(again.map((e) => [e.short_id, e.to])).toEqual([["jx7aaaa", "needs_input"]]);
    expect(settled.size).toBe(2);
  });
  test("a killed session settles whatever its state", () => {
    const out = settleRows([{ id: "jx7aaaa1", work_state: "idle", is_killed: true }], new Set(["jx7aaaa1"]), new Set(), wanted);
    expect(out[0].to).toBe("killed");
  });
  test("a session that pinned done and files dormant under a park has delivered: waiting for done settles", () => {
    const parked = [{ id: "jx7aaaa1", work_state: "dormant", thread_state_status: "done" }];
    expect(settleRows(parked, new Set(["jx7aaaa1"]), new Set(), wanted).map((e) => e.to)).toEqual(["done"]);
    // Asked for dormant, it reads as what it is; a dormant pin is no delivery.
    expect(settleRows(parked, new Set(["jx7aaaa1"]), new Set(), parseUntilStates("dormant")).map((e) => e.to)).toEqual(["dormant"]);
    expect(settleRows([{ id: "jx7aaaa1", work_state: "dormant", thread_state_status: "dormant" }], new Set(["jx7aaaa1"]), new Set(), wanted)).toEqual([]);
  });
});

describe("a worker waiting in the work queue", () => {
  // A queued worker has no process yet and reads dormant (a machine wakes it).
  // A wait that counted that as settled woke its orchestrator to an empty worker.
  test("keeps the wait open in either mode until it starts, then settles as usual", () => {
    const settled = parseUntilStates("settled");
    const watched = new Set(["jx7aaaa1"]);
    const done = new Set<string>();
    // Eleven minutes in, still queued: nothing settles, even asked for dormant.
    expect(settleRows([{ id: "jx7aaaa1", work_state: "dormant", start_queued: true }], watched, done, settled)).toEqual([]);
    expect(settleRows([{ id: "jx7aaaa1", work_state: "dormant", start_queued: true }], watched, new Set(), parseUntilStates("dormant"))).toEqual([]);
    expect(untilReached(settled, { a: { state: "dormant", queued: true } }, true)).toBe(false);
    // Started and working, then settled.
    expect(settleRows([{ id: "jx7aaaa1", work_state: "working", start_queued: false }], watched, done, settled)).toEqual([]);
    expect(settleRows([{ id: "jx7aaaa1", work_state: "done", start_queued: false }], watched, done, settled).map((e) => e.to)).toEqual(["done"]);
    expect(untilReached(settled, { a: { state: "done", queued: false } }, true)).toBe(true);
    // A queued worker that is killed has nothing more to report.
    expect(settleRows([{ id: "jx7aaaa1", work_state: "idle", is_killed: true, start_queued: true }], watched, new Set(), settled).map((e) => e.to)).toEqual(["killed"]);
  });

  test("the team form (--team, -g, -m) keeps waiting too: the feed's rows carry the queue flag", () => {
    const feed = (queued: boolean, work_state: string) => ({ conversations: [{ id: "jx7aaaa1", work_state, start_queued: queued }] });
    const watched = new Set(["jx7aaaa1"]);
    const settled = parseUntilStates("settled");
    expect(settleRows(feedToSessions(feed(true, "dormant")).sessions, watched, new Set(), settled)).toEqual([]);
    expect(settleRows(feedToSessions(feed(false, "done")).sessions, watched, new Set(), settled).map((e) => e.to)).toEqual(["done"]);
  });
});

describe("feedToSessions", () => {
  test("passes on what the server read of a stall, and leaves it out when an older server sent nothing", () => {
    const [stalled, unread] = feedToSessions({ conversations: [{ id: "jx7aaaa1", is_unresponsive: true, awaiting_input: true }, { id: "jx7bbbb1" }] }).sessions;
    expect([stalled.is_unresponsive, stalled.awaiting_input]).toEqual([true, true]);
    expect(JSON.parse(JSON.stringify(unread))).not.toHaveProperty("is_unresponsive");
    expect(JSON.parse(JSON.stringify(unread))).not.toHaveProperty("awaiting_input");
  });
  test("keeps the server's distinct short id so team listings print the ref that reaches the row", () => {
    const out = feedToSessions({ conversations: [{ id: "jx71mcb0qea36qgd", short_id: "jx71mcb0", title: "t" }, { id: "jx7solo0aaaaaaaa", title: "u" }] });
    expect(out.sessions.map((s: any) => s.short_id)).toEqual(["jx71mcb0", undefined]);
  });
});

describe("pendingWords", () => {
  test("a session with no machine yet says what its card says, never queued", () => {
    expect(pendingWords({ start_queued: true, work_state: "dormant", activity: { flavor: "queued", words: "Waiting to start · 2nd" } })).toBe("Waiting to start · 2nd");
    expect(pendingWords({ start_queued: true, work_state: "dormant" })).toBe("Waiting to start");
  });
  test("any other session says its state", () => {
    expect(pendingWords({ start_queued: false, work_state: "needs_input" })).toBe("needs input");
  });
});
