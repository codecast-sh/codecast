import { describe, expect, test } from "bun:test";
import { GROW_MS, GROW_RETRY_MS, growthAfter, planGrowth } from "./poolGrowth";

const NOW = 1_800_000_000_000;
const REPO = "github.com/acme/app";
const pool = { team: "t1", name: "Acme Worker" };
const box = (device_id: string, over: object = {}) => ({
  device_id, user_id: "u", is_remote: true, platform: "linux", last_seen: NOW, routing_pool: pool, line_slots: [{ origin: "git@github.com:acme/app.git", runs: 2 }],
  cloud_host: { managed_by: "mac", provider: "aws", instance_id: `i-${device_id}`, state: "running", at: NOW }, ...over,
});
const policy = (over: object = {}) => ({ cloud_autoscale: { enabled: true, max_extra: 2, size: "t3.2xlarge", at: 1 }, ...over });
const mac = { device_id: "mac", user_id: "u", is_remote: false, last_seen: NOW };
const added = (id: string, over: object = {}) => box(id, { cloud_host: { managed_by: "mac", provider: "aws", instance_id: `i-${id}`, state: "running", autoscaled: true, at: NOW }, ...over });
const plan = (...rows: any[]) => planGrowth([mac, ...rows], "t1", REPO, NOW);

describe("planGrowth", () => {
  test("adds a machine through the computer that manages the template, up to the cap", () => {
    expect(plan(box("a", policy()))).toMatchObject({ do: "add", manager: "mac", template: { device_id: "a" } });
    expect(plan(box("a", policy()), added("b"))).toMatchObject({ do: "add" });
    expect(plan(box("a", policy()), added("b"), added("c"))).toMatchObject({ do: "nothing", why: "it already added 2 of 2" });
    // One whose filing in the pool failed still counts, and one that is gone does not.
    expect(plan(box("a", policy()), added("b"), added("c", { routing_pool: undefined })).do).toBe("nothing");
    expect(plan(box("a", policy()), added("b"), added("c", { cloud_host: { autoscaled: true, state: "missing" } })).do).toBe("add");
  });
  test("adds nothing where nobody switched it on, or for another team's pool or another repository", () => {
    for (const row of [box("a"), box("a", policy({ cloud_autoscale: { enabled: false, max_extra: 2, size: "t3.2xlarge", at: 1 } })), box("a", policy({ routing_pool: { team: "t2", name: "Other" } })), box("a", policy({ line_slots: [] }))]) expect(plan(row).do).toBe("nothing");
  });
  test("one at a time, and a failed try waits before the next", () => {
    const after = (status: string, ago: number) => plan(box("a", policy({ pool_growth: { status, at: NOW - ago } }))).do;
    expect(after("running", GROW_MS - 1)).toBe("nothing");
    expect(after("running", GROW_MS)).toBe("add");
    expect(after("failed", GROW_RETRY_MS - 1)).toBe("nothing");
    expect(after("failed", GROW_RETRY_MS)).toBe("add");
    expect(after("ok", 1)).toBe("add");
  });
  test("at the cap after a failed try, only finishes the machine left half ready", () => {
    expect(plan(box("a", policy({ pool_growth: { status: "failed", at: NOW - GROW_RETRY_MS } })), added("b"), added("c", { routing_pool: undefined }))).toMatchObject({ do: "add", finish_only: true });
  });
  test("wakes a sleeping machine first, policy or not, and never one kept for something", () => {
    const asleep = (over: object = {}) => box("z", { last_seen: NOW - 3_600_000, cloud_host: { managed_by: "mac", provider: "aws", instance_id: "i-z", state: "stopped", at: NOW }, ...over });
    expect(plan(box("a", policy()), asleep())).toEqual({ do: "wake", device_id: "z" });
    expect(plan(box("a"), asleep())).toEqual({ do: "wake", device_id: "z" });
    expect(plan(box("a", policy()), asleep({ wake_requested_at: NOW - 1000 })).do).toBe("nothing");
    expect(plan(box("a", policy()), asleep({ wake_requested_at: NOW - 600_000 })).do).toBe("add");
    expect(plan(box("a"), asleep({ reserved_for: "records, until lifted" })).do).toBe("nothing");
  });
  test("waits while the managing computer is offline", () => {
    expect(planGrowth([{ ...mac, last_seen: NOW - 3_600_000 }, box("a", policy())], "t1", REPO, NOW).do).toBe("nothing");
  });
});

test("the try's outcome is read from the managing computer's report, never from one before it", () => {
  const running = { status: "running", at: NOW };
  expect(growthAfter(running, { action: "grow", status: "failed", at: NOW + 1, detail: "blocked" })).toEqual({ status: "failed", at: NOW + 1, detail: "blocked" });
  expect(growthAfter(running, { action: "grow", status: "ok", at: NOW + 1 })).toEqual({ status: "ok", at: NOW + 1 });
  for (const a of [{ action: "grow", status: "failed", at: NOW - 1 }, { action: "grow", status: "running", at: NOW + 1 }, { action: "wake", status: "ok", at: NOW + 1 }, undefined]) expect(growthAfter(running, a)).toBeNull();
});
