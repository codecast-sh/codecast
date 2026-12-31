import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { COLLECTION_RETENTION, DETAIL_CACHE_TTL_MS, MAX_CACHED_PLAN_SENT_NOTES } from "../cacheRetention";
import { DETAIL_ROW_CAPS, pinDetailRows, resetDetailPins } from "../../lib/detailRows";
import { PLAN_REVIEW_REPLICATION, PLAN_REVIEW_SYNC_COLLECTIONS } from "../clientSyncRegistry.planReview";

// planRounds holds the text of an earlier round a plan's Changes view compared against (hooks/usePlanRoundText), planSentNotes
// the person's own sent notes shown beside their blocks (hooks/useSyncPlanReview). Both are this window's own cache.

const state = () => useInboxStore.getState() as any;
const id = (n: number) => `p1:${n}`;
const round = (n: number) => ({ _id: id(n), plan_id: "p1", round: n, text: `text ${n}`, hash: `h${n}`, _cachedAt: n });

beforeEach(() => {
  useInboxStore.setState({ planRounds: {}, planSentNotes: {}, pending: {}, syncRole: "host" } as any);
  resetDetailPins();
});

describe("the registration", () => {
  it("feeds both from the queries that fill them, and never replicates them to another window", () => {
    expect(PLAN_REVIEW_SYNC_COLLECTIONS.planRounds.feeds).toEqual(["reviewNotes.planRoundOf"]);
    expect(PLAN_REVIEW_SYNC_COLLECTIONS.planSentNotes.feeds).toEqual(["reviewNotes.planReviewState"]);
    expect(PLAN_REVIEW_REPLICATION).toEqual({ planRounds: "local", planSentNotes: "local" });
  });
});

describe("planRounds is capped like the detail collections", () => {
  const CAP = DETAIL_ROW_CAPS.planRounds;
  const fed = (from: number, count: number) => {
    for (let n = from; n < from + count; n++) state().syncTable("planRounds", [round(n)]);
  };

  it("keeps the most recently opened rounds, never more than the cap", () => {
    fed(1, CAP + 3);
    expect(Object.keys(state().planRounds)).toHaveLength(CAP);
    for (let n = 1; n <= 3; n++) expect(state().planRounds[id(n)]).toBeUndefined();
    expect(state().planRounds[id(CAP + 3)]).toBeDefined();
  });

  it("never evicts the round an open view reads", () => {
    fed(1, CAP);
    const release = pinDetailRows("planRounds", [id(1)]);
    fed(CAP + 1, 2);
    expect(state().planRounds[id(1)]).toBeDefined();
    release();
    fed(CAP + 3, 1);
    expect(state().planRounds[id(1)]).toBeUndefined();
  });

  it("holds the same cap at boot, oldest first", () => {
    const rows = Array.from({ length: CAP + 2 }, (_, i) => ({ ...round(i + 1), _cachedAt: Date.now() - (CAP + 2 - i) * 1000 }));
    const { keep, drop } = COLLECTION_RETENTION.planRounds(rows, Date.now());
    expect(keep).toHaveLength(CAP);
    expect([...drop].sort()).toEqual([id(1), id(2)]);
  });
});

describe("planSentNotes retention at boot", () => {
  const note = (n: number, sent_at: number) => ({ _id: `n${n}`, plan_id: "p1", round: 1, quote: "q", body: "b", block_index: 0, created_at: sent_at, sent_at });

  it("keeps the newest notes up to the cap and drops the rest", () => {
    const now = Date.now();
    const rows = Array.from({ length: MAX_CACHED_PLAN_SENT_NOTES + 2 }, (_, i) => note(i, now - (MAX_CACHED_PLAN_SENT_NOTES + 2 - i) * 1000));
    const { keep, drop } = COLLECTION_RETENTION.planSentNotes(rows, now);
    expect(keep).toHaveLength(MAX_CACHED_PLAN_SENT_NOTES);
    expect([...drop].sort()).toEqual(["n0", "n1"]);
  });

  it("drops a note sent longer ago than three detail lifetimes", () => {
    const now = Date.now();
    const { keep, drop } = COLLECTION_RETENTION.planSentNotes([note(1, now - DETAIL_CACHE_TTL_MS * 3 - 1000), note(2, now - 1000)], now);
    expect(keep.map((r: any) => r._id)).toEqual(["n2"]);
    expect(drop).toEqual(["n1"]);
  });
});
