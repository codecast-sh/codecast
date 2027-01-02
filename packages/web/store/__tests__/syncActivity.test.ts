import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore, type InboxSession } from "../inboxStore";
import {
  __resetSyncActivityForTests,
  beginSyncInflight,
  lastRangePassStartMono,
  lastSyncApplyMono,
  monotonicNow,
  syncApplySeq,
  syncInflightCount,
} from "../syncActivity";
import { createCatchUpRunner } from "../../hooks/useSyncChangeFeed";
import { createRecoveryController } from "../../hooks/useRecoveryPoll";
import { INBOX_FACT_FIELDS } from "@codecast/shared/contracts";

// The quiescence inputs of the digest compare (sync-convergence C6 gate 4):
// row-channel applies stamp the activity clock, catch-up operations count as
// in flight while they run. Both are read by evaluateInboxCompare; this pins
// the writers.

const A = "a".repeat(32);

beforeEach(() => {
  __resetSyncActivityForTests();
  useInboxStore.setState({ sessions: {}, sessionDecisions: {}, currentUser: null } as any);
});

describe("row applies stamp the activity clock", () => {
  it("syncTable on sessions and sessionDecisions bumps the apply sequence when a row changed", () => {
    expect(lastSyncApplyMono()).toBe(Number.NEGATIVE_INFINITY);
    useInboxStore.getState().syncTable("sessions", [{ _id: A, session_id: "s", agent_type: "claude_code", updated_at: 1 } as InboxSession]);
    expect(syncApplySeq()).toBe(1);
    expect(Number.isFinite(lastSyncApplyMono())).toBe(true);
    useInboxStore.getState().syncTable("sessionDecisions", [{ _id: "d".repeat(32), conversation_id: A, status: "pending", created_at: 1 }]);
    expect(syncApplySeq()).toBe(2);
  });

  it("a value-identical re-push is not catch-up: it leaves the clock alone", () => {
    // A busy account re-emits the sessions window every few seconds (liveness
    // heartbeats re-run the query); the facts ride the overlay, so the base
    // channel's rows are byte-identical. Stamping those kept the compare gated
    // on not_quiescent forever.
    const row = { _id: A, session_id: "s", agent_type: "claude_code", status: "active", title: "t" } as InboxSession;
    useInboxStore.getState().syncTable("sessions", [row]);
    expect(syncApplySeq()).toBe(1);
    useInboxStore.getState().syncTable("sessions", [{ ...row }]);
    useInboxStore.getState().syncTable("sessions", [{ ...row }]);
    expect(syncApplySeq()).toBe(1);
    // An empty push on an empty collection is a no-op too.
    useInboxStore.getState().syncTable("sessionDecisions", []);
    expect(syncApplySeq()).toBe(1);
    // A real field change stamps again.
    useInboxStore.getState().syncTable("sessions", [{ ...row, title: "renamed" }]);
    expect(syncApplySeq()).toBe(2);
  });

  it("a heartbeat re-push of the base channel (facts null, overlay owns them) leaves the clock alone", () => {
    const row = { _id: A, session_id: "s", agent_type: "claude_code", status: "active", title: "t" } as InboxSession;
    useInboxStore.getState().syncTable("sessions", [row]);
    useInboxStore.getState().applyInboxLivenessPayload("mine", {
      liveness: { [A]: { agent_status: "working", is_idle: false, updated_at: 5, message_count: 3 } },
      projection: { v: 2, epoch: 60_000, tally: null, set_digest: null, truncated: [] },
    } as any);
    const seq = syncApplySeq();
    // The base channel re-emits with the facts blank (server strips them).
    const stripped: any = { ...row };
    for (const f of INBOX_FACT_FIELDS) stripped[f] = null; // stripInboxLiveness, server side
    useInboxStore.getState().syncTable("sessions", [stripped]);
    expect(syncApplySeq()).toBe(seq);
    expect((useInboxStore.getState().sessions[A] as any).updated_at).toBe(5);
  });

  it("the user doc and other churn channels do not count as catch-up", () => {
    useInboxStore.getState().syncTable("currentUser", { _id: "u".repeat(32), name: "me" });
    expect(syncApplySeq()).toBe(0);
  });
});

describe("in-flight catch-up operations", () => {
  it("beginSyncInflight counts until released, and a release is idempotent", () => {
    const a = beginSyncInflight("range");
    const b = beginSyncInflight("crawl");
    expect(syncInflightCount()).toBe(2);
    a();
    a();
    expect(syncInflightCount()).toBe(1);
    b();
    expect(syncInflightCount()).toBe(0);
  });

  it("the pass clock takes the START of a completed range, never a failed one, a crawl or a poll", () => {
    expect(lastRangePassStartMono()).toBe(Number.NEGATIVE_INFINITY);
    beginSyncInflight("range")();
    beginSyncInflight("crawl")(true);
    beginSyncInflight("poll")(true);
    expect(lastRangePassStartMono()).toBe(Number.NEGATIVE_INFINITY);
    const release = beginSyncInflight("range");
    const begun = monotonicNow();
    while (monotonicNow() - begun < 2);
    release(true);
    expect(lastRangePassStartMono()).toBeLessThanOrEqual(begun);
    expect(Number.isFinite(lastRangePassStartMono())).toBe(true);
  });

  describe("a catch-up run moves the pass clock only when it replayed the person's whole log", () => {
    const ME = `user:${"u".repeat(32)}`;
    const TEAM = `team:${"t".repeat(32)}`;
    const head = (scope_key: string, position: number, floor = 0) => ({ scope_key, position, floor });
    const range = (args: any) => "scope_key" in args;
    /** One run through the real runner; says whether the clock moved. */
    const moved = async (cursors: Record<string, number>, query: (args: any) => unknown): Promise<boolean> => {
      __resetSyncActivityForTests();
      useInboxStore.setState({ syncMeta: Object.fromEntries(Object.entries(cursors).map(([k, cursor]) => [`synclog:v1:${k}`, { cursor }])) } as any);
      await new Promise<void>((done) => createCatchUpRunner({ query: async (_fn: unknown, args: any) => query(args) }, { onError: () => {}, onSettled: done })());
      expect(syncInflightCount()).toBe(0);
      return Number.isFinite(lastRangePassStartMono());
    };
    const fail = () => { throw new Error("offline"); };
    const drained = (args: any) => ({ actions: [], nextFrom: args.from + 4, hasMore: false });

    it("a replay to the head, or a log already at its head, moves it", async () => {
      expect(await moved({ [ME]: 1 }, (a) => (range(a) ? drained(a) : { heads: [head(ME, 5)] }))).toBe(true);
      expect(await moved({ [ME]: 5 }, (a) => (range(a) ? fail() : { heads: [head(ME, 5)] }))).toBe(true);
    });

    it("a failed range leaves it, though the scope error stays inside the pass", async () => {
      expect(await moved({ [ME]: 1 }, (a) => (range(a) ? fail() : { heads: [head(ME, 5)] }))).toBe(false);
    });

    it("the page cap short of the head leaves it", async () => {
      expect(await moved({ [ME]: 1 }, (a) => (range(a) ? { actions: [], nextFrom: a.from + 1, hasMore: true } : { heads: [head(ME, 30_000)] }))).toBe(false);
    });

    it("absent heads, a cold cursor, a resync or an empty answer below the head leave it", async () => {
      expect(await moved({ [ME]: 1 }, fail)).toBe(false);
      expect(await moved({ [ME]: 1 }, () => null)).toBe(false);
      expect(await moved({ [ME]: 1 }, () => ({ heads: [] }))).toBe(false);
      expect(await moved({}, () => ({ heads: [head(ME, 5)] }))).toBe(false);
      expect(await moved({ [ME]: 1 }, () => ({ heads: [head(ME, 5, 3)] }))).toBe(false);
      expect(await moved({ [ME]: 1 }, (a) => (range(a) ? { resync: true } : { heads: [head(ME, 5)] }))).toBe(false);
      expect(await moved({ [ME]: 1 }, (a) => (range(a) ? { actions: [], nextFrom: a.from, hasMore: false } : { heads: [head(ME, 5)] }))).toBe(false);
    });

    it("a team scope neither holds it back nor moves it for the person's", async () => {
      const heads = { heads: [head(TEAM, 5), head(ME, 5)] };
      const only = (ok: string) => (a: any) => (!range(a) ? heads : a.scope_key === ok ? drained(a) : fail());
      expect(await moved({ [ME]: 1, [TEAM]: 1 }, only(ME))).toBe(true);
      expect(await moved({ [ME]: 1, [TEAM]: 1 }, only(TEAM))).toBe(false);
    });
  });

  it("a recovery poll is in flight for exactly the duration of its fetch", async () => {
    let resolveFetch: () => void = () => {};
    const c = createRecoveryController({
      getLastSync: () => 0,
      staleMs: 1,
      now: () => 10_000,
      fetchAndApply: () => new Promise<void>((r) => { resolveFetch = r; }),
    });
    const p = c.tick();
    expect(syncInflightCount()).toBe(1);
    resolveFetch();
    await p;
    expect(syncInflightCount()).toBe(0);
  });
});
