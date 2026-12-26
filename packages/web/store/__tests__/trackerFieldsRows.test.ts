import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { COLLECTION_RETENTION } from "../cacheRetention";
import { REPLICATION_CLASSIFICATION } from "../clientSyncRegistry";
import { DATA_SCOPE } from "../clientSyncRegistry.scope";
import { applyCollectionFeed } from "../../hooks/useSyncCollection";
import { trackerFieldsFeed } from "../../hooks/useTrackerFields";
import { deleteAllowed } from "../idbCollectionDiff";
import { DETAIL_ROW_CAPS, pinDetailRows, resetDetailPins } from "../../lib/detailRows";

// trackerFields holds the fields a synced task's tracker has that a task does not (hooks/useTrackerFields), keyed by
// the task's id, for each task a surface opened. A `tasks` row never carries them.

const state = () => useInboxStore.getState() as any;
const id = (n: number) => `task${n}`;
const fields = [{ key: "cycle", type: "choice", text: "#12" }];
const feed = (n: number, answer: unknown) => {
  const opts = trackerFieldsFeed(id(n));
  applyCollectionFeed("trackerFields", answer, opts.select as any, opts.syncOpts);
};

beforeEach(() => {
  useInboxStore.setState({ trackerFields: {}, tasks: {}, pending: {}, syncRole: "host" } as any);
  resetDetailPins();
});

describe("a taskMining.webTrackerFields answer lands one row under the task's id", () => {
  it("holds the fields, stamped with when it was fed", () => {
    feed(1, { _id: id(1), fields });
    expect(state().trackerFields[id(1)]).toMatchObject({ _id: id(1), fields });
    expect(state().trackerFields[id(1)]._cachedAt).toBeGreaterThan(0);
  });
  it("a task with no fields holds an empty row, so the surface knows the server answered", () => {
    feed(1, { _id: id(1), fields: [] });
    expect(state().trackerFields[id(1)].fields).toEqual([]);
  });
  it("a null answer (no access) drops the held row, so a task nobody may open shows nothing from the cache", () => {
    feed(1, { _id: id(1), fields });
    feed(2, { _id: id(2), fields });
    feed(1, null);
    expect(state().trackerFields[id(1)]).toBeUndefined();
    expect(state().trackerFields[id(2)]).toBeDefined();
  });
  it("and the drop reaches the disk, for a row keyed by the server's id too, until an answer carries the row again", () => {
    const real = "k57abcdefghijklmnopqrstuvwxyz012";
    const opts = trackerFieldsFeed(real);
    const answer = (data: unknown) => applyCollectionFeed("trackerFields", data, opts.select as any, opts.syncOpts);
    answer({ _id: real, fields });
    expect(deleteAllowed("trackerFields", real, state().pending)).toBe(false);
    answer(null);
    expect(state().trackerFields[real]).toBeUndefined();
    expect(deleteAllowed("trackerFields", real, state().pending)).toBe(true);
    answer({ _id: real, fields });
    expect(state().trackerFields[real].fields).toEqual(fields);
    expect(deleteAllowed("trackerFields", real, state().pending)).toBe(false);
  });
  it("an unchanged answer keeps the row's stamp, so a push does not rewrite it", () => {
    feed(1, { _id: id(1), fields });
    const first = state().trackerFields[id(1)]._cachedAt;
    feed(1, { _id: id(1), fields });
    expect(state().trackerFields[id(1)]._cachedAt).toBe(first);
  });
  it("a change replaces the fields wholesale: a cleared field is gone", () => {
    feed(1, { _id: id(1), fields: [...fields, { key: "estimate", type: "number", number: 3 }] });
    feed(1, { _id: id(1), fields });
    expect(state().trackerFields[id(1)].fields).toEqual(fields);
  });
  it("never writes them onto the task's list row", () => {
    state().syncTable("tasks", [{ _id: id(1), short_id: "ct-1", title: "t", status: "open", priority: "low", created_at: 1, updated_at: 1 }]);
    feed(1, { _id: id(1), fields });
    expect(state().tasks[id(1)].fields).toBeUndefined();
  });
});

describe("the collection is registered as a local detail collection", () => {
  it("is entity-scoped and not replicated between windows", () => {
    expect(DATA_SCOPE.trackerFields).toBe("entity");
    expect(REPLICATION_CLASSIFICATION.trackerFields).toBe("local");
  });
});

describe("the collection is capped like the detail collections", () => {
  const CAP = DETAIL_ROW_CAPS.trackerFields;
  const fed = (from: number, count: number) => {
    for (let n = from; n < from + count; n++) state().syncTable("trackerFields", [{ _id: id(n), fields: [], _cachedAt: n }]);
  };
  it("keeps the most recently opened rows, never more than the cap", () => {
    fed(1, CAP + 3);
    expect(Object.keys(state().trackerFields)).toHaveLength(CAP);
    for (let n = 1; n <= 3; n++) expect(state().trackerFields[id(n)]).toBeUndefined();
    expect(state().trackerFields[id(CAP + 3)]).toBeDefined();
  });
  it("never evicts the row an open task reads", () => {
    fed(1, CAP);
    const release = pinDetailRows("trackerFields", [id(1)]);
    fed(CAP + 1, 2);
    expect(state().trackerFields[id(1)]).toBeDefined();
    release();
    fed(CAP + 3, 1);
    expect(state().trackerFields[id(1)]).toBeUndefined();
  });
  it("holds the same cap at boot, oldest first", () => {
    const rows = Array.from({ length: CAP + 2 }, (_, i) => ({ _id: id(i + 1), fields: [], _cachedAt: Date.now() - (CAP + 2 - i) * 1000 }));
    const { keep, drop } = COLLECTION_RETENTION.trackerFields(rows, Date.now());
    expect(keep).toHaveLength(CAP);
    expect([...drop].sort()).toEqual([id(1), id(2)]);
  });
});
