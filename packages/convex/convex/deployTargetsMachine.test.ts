import { beforeEach, describe, expect, test } from "bun:test";
import { publish } from "./deployTargets";
import { REPO, TARGETS, TEAM, TOKEN, ctxFor, seed, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

describe("a target pinned to one machine (DP10, DeployTarget.machine)", () => {
  const pub = (ctx: any, device: string, root: string, cli: Record<string, unknown> = { machine: "a1b2c3d4" }) =>
    (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [TARGETS[0], { ...TARGETS[2], ...cli }], device_id: device, root });
  const where = (t: any, name: string) => { const r = t.deploy_targets.find((x: any) => x.name === name); return [r.device_id, r.root, r.machine]; };

  test("only its machine places it; every other publish keeps it there, even one by a cast that drops the key", async () => {
    const t = await seed("admin");
    const ctx = ctxFor(t);
    // Declared from another machine first: the pin stands, and nothing runs the target until its machine publishes.
    await pub(ctx, "box-0001", "/box/repo");
    expect(where(t, "cli")).toEqual([undefined, undefined, "a1b2c3d4"]);
    expect(where(t, "backend")).toEqual(["box-0001", "/box/repo", undefined]);
    await pub(ctx, "a1b2c3d4e5f60718", "/mac/repo");
    expect(where(t, "cli")).toEqual(["a1b2c3d4e5f60718", "/mac/repo", "a1b2c3d4"]);
    expect(where(t, "backend")).toEqual(["a1b2c3d4e5f60718", "/mac/repo", undefined]);
    // Another machine's publish moves the unpinned targets and leaves the pinned one, with or without the key.
    await pub(ctx, "box-0001", "/box/repo");
    await pub(ctx, "box-0001", "/box/repo", {});
    expect(where(t, "cli")).toEqual(["a1b2c3d4e5f60718", "/mac/repo", "a1b2c3d4"]);
    expect(where(t, "backend")).toEqual(["box-0001", "/box/repo", undefined]);
  });

  test("its own machine unpins it by publishing a file without the key", async () => {
    const t = await seed("admin");
    const ctx = ctxFor(t);
    await pub(ctx, "a1b2c3d4e5f60718", "/mac/repo");
    await pub(ctx, "a1b2c3d4e5f60718", "/mac/repo", {});
    expect(where(t, "cli")).toEqual(["a1b2c3d4e5f60718", "/mac/repo", undefined]);
    await pub(ctx, "box-0001", "/box/repo", {});
    expect(where(t, "cli")).toEqual(["box-0001", "/box/repo", undefined]);
  });
});
