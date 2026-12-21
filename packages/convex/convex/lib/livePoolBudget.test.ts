import { describe, expect, test } from "bun:test";
import { prioritizeLivePoolIds } from "./livePoolBudget";

// Past LIVE_POOL_HYDRATE_BUDGET only the head of this order joins the pool, so
// the order decides which live children can still lift or keep their parent
// working: a child with a pending `cast decide` first, then children with a
// non-idle status by newest status change, then idle ones by heartbeat.
describe("prioritizeLivePoolIds", () => {
  const maps = {
    agentStatusMap: new Map<string, unknown>([["idle_new", "idle"], ["work_old", "working"], ["work_new", "working"], ["perm", "permission_blocked"], ["decides", "idle"]]),
    agentStatusUpdatedAtMap: new Map<string, number>([["idle_new", 900], ["work_old", 100], ["work_new", 500], ["perm", 300], ["decides", 1]]),
    lastHeartbeatMap: new Map<string, number>([["no_status", 950]]),
  };

  test("pending decisions first, then non-idle by newest status change, then the rest", () => {
    const ids = ["idle_new", "work_old", "no_status", "decides", "work_new", "perm"];
    expect(prioritizeLivePoolIds(ids, maps, new Set(["decides"]))).toEqual(["decides", "work_new", "perm", "work_old", "no_status", "idle_new"]);
  });

  test("a worker's pending decision survives a cut to one slot over every busy session", () => {
    const ids = ["work_new", "work_old", "perm", "decides"];
    expect(prioritizeLivePoolIds(ids, maps, new Set(["decides"])).slice(0, 1)).toEqual(["decides"]);
  });

  test("leaves its input untouched", () => {
    const ids = ["idle_new", "work_new"];
    prioritizeLivePoolIds(ids, maps, new Set());
    expect(ids).toEqual(["idle_new", "work_new"]);
  });
});
