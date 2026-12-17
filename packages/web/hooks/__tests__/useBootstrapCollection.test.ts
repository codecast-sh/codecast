import { afterEach, describe, expect, test, beforeEach } from "bun:test";
import { loadFloorOnce, bootstrapKey, floorScopeKeys, resetBootstrapFloors, startBootstrapFloor } from "../useBootstrapCollection";
import { clearProtectedInboxMemory, useInboxStore } from "../../store/inboxStore";
import { beginHosting, promoteToHost } from "../../store/syncReplication";
import { resetTakeoverPacingForTests, takeoverPacing } from "../../lib/takeoverPacing";

// The bootstrap floor (sync-log-cargo E8) is a one-shot per (collection, args)
// per page session: the rows land in the store exactly once, however many
// mounts share the key, and a failed fetch is forgotten so the next mount
// retries. Re-applying a stale snapshot on remount would overwrite log patches
// that arrived after the floor was cut.

beforeEach(() => resetBootstrapFloors());

describe("loadFloorOnce", () => {
  test("two mounts on one key fetch once and apply once", async () => {
    let fetches = 0;
    const applied: any[][] = [];
    const fetch = async () => { fetches++; return [{ _id: "a" }]; };
    const key = bootstrapKey("tasks", { team_id: "T" });
    const [r1, r2] = await Promise.all([
      loadFloorOnce(key, fetch, (rows) => applied.push(rows)),
      loadFloorOnce(key, fetch, (rows) => applied.push(rows)),
    ]);
    expect(fetches).toBe(1);
    expect(applied).toHaveLength(1);
    expect(r1).toEqual(r2);
    // A later remount (the floor already landed) gets the rows but applies nothing.
    await loadFloorOnce(key, fetch, (rows) => applied.push(rows));
    expect(applied).toHaveLength(1);
  });

  test("a non-array payload applies as an empty floor", async () => {
    const applied: any[][] = [];
    await loadFloorOnce("k", async () => ({ nope: true }), (rows) => applied.push(rows));
    expect(applied).toEqual([[]]);
  });

  test("a failed fetch is forgotten so the next mount retries", async () => {
    let n = 0;
    const fetch = async () => { if (++n === 1) throw new Error("offline"); return [{ _id: "b" }]; };
    await expect(loadFloorOnce("k", fetch, () => {})).rejects.toThrow("offline");
    const applied: any[][] = [];
    await loadFloorOnce("k", fetch, (rows) => applied.push(rows));
    expect(n).toBe(2);
    expect(applied).toEqual([[{ _id: "b" }]]);
  });

  test("a floor whose fence went stale (resync, sign-out) resolves but applies nothing", async () => {
    const applied: any[][] = [];
    let live = true;
    const p = loadFloorOnce("k", async () => { live = false; return [{ _id: "stale" }]; }, (rows) => applied.push(rows), () => live);
    expect(await p).toEqual([{ _id: "stale" }]);
    expect(applied).toEqual([]);
  });

  test("distinct args are distinct floors", async () => {
    let fetches = 0;
    const fetch = async () => { fetches++; return []; };
    await loadFloorOnce(bootstrapKey("docs", { workspace: "personal" }), fetch, () => {});
    await loadFloorOnce(bootstrapKey("docs", { workspace: "team", team_id: "T" }), fetch, () => {});
    expect(fetches).toBe(2);
  });
});

describe("floorScopeKeys", () => {
  test("a personal floor waits on the user scope; a team floor on the user AND team scopes", () => {
    expect(floorScopeKeys({ workspace: "personal" }, "u1")).toEqual(["user:u1"]);
    expect(floorScopeKeys({ workspace: "team", team_id: "T" }, "u1")).toEqual(["user:u1", "team:T"]);
  });
  test("unresolvable until there is a principal and args", () => {
    expect(floorScopeKeys("skip", "u1")).toBeNull();
    expect(floorScopeKeys({ workspace: "personal" }, null)).toBeNull();
  });
});

// A window promoted to sync host (ct-112518) keeps the floors its replica
// already holds, until the floor contract is voided: an epoch bump clears the
// landed record, and the next floor is cut again.
describe("startBootstrapFloor over a replica's landed floors", () => {
  const args = { workspace: "personal" };
  // The store is shared with later files: leave no landed record or pace window behind.
  afterEach(() => {
    useInboxStore.getState().setSyncLogFloorsLanded({});
    resetTakeoverPacingForTests();
  });
  const run = (convex: { query: () => Promise<any> }) => new Promise<void>((resolve) => {
    const s = useInboxStore.getState();
    startBootstrapFloor({ convex, key: "tasks", query: "tasks:webList", args, principal: "u1", epoch: s.syncLogFloorEpoch, opts: () => ({}), onReady: resolve });
  });

  test("a landed floor is not fetched; after an epoch bump it is", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    useInboxStore.getState().setSyncLogFloorsLanded({ [bootstrapKey("tasks", args)]: true });
    let queries = 0;
    const convex = { query: async () => { queries++; return []; } };
    await run(convex);
    expect(queries).toBe(0);

    useInboxStore.getState().bumpSyncLogFloorEpoch();
    expect(useInboxStore.getState().syncLogFloorsLanded).toEqual({});
    await run(convex);
    expect(queries).toBe(1);
    expect(useInboxStore.getState().syncLogFloorsLanded).toEqual({ [bootstrapKey("tasks", args)]: true });
  });
  const landed = () => useInboxStore.getState().setSyncLogFloorsLanded({ [bootstrapKey("tasks", args)]: true });
  const counting = () => {
    const c = { queries: 0, query: async () => { c.queries++; return []; } };
    return c;
  };

  test("a cold start, whose store names no floor, cuts it", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    useInboxStore.getState().setSyncLogFloorsLanded({});
    const convex = counting();
    await run(convex);
    expect(convex.queries).toBe(1);
  });

  test("a new account cuts every floor: sign-out forgets the landed record", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    landed();
    clearProtectedInboxMemory();
    expect(useInboxStore.getState().syncLogFloorsLanded).toEqual({});
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    const convex = counting();
    await run(convex);
    expect(convex.queries).toBe(1);
  });

  test("a follower promoted with its replica complete keeps the floor and paces what still applies", async () => {
    resetTakeoverPacingForTests();
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    landed();
    promoteToHost({ synced: () => true, stop: () => {} } as any, () => ({ stop: () => {}, tee: () => {} }) as any);
    expect(takeoverPacing()).toBe(true);
    const convex = counting();
    await run(convex);
    expect(convex.queries).toBe(0);
  });

  test("a follower promoted mid-snapshot, or a solo fallback, cuts every floor its store names", async () => {
    resetTakeoverPacingForTests();
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    // A snapshot cut off part way can carry the landed record without the rows.
    landed();
    promoteToHost({ synced: () => false, stop: () => {} } as any, () => ({ stop: () => {}, tee: () => {} }) as any);
    expect(takeoverPacing()).toBe(false);
    const convex = counting();
    await run(convex);
    expect(convex.queries).toBe(1);

    // The solo fallback takes the host role the same way (armSoloFallback).
    resetBootstrapFloors();
    landed();
    beginHosting(false);
    await run(convex);
    expect(convex.queries).toBe(2);
  });
});
