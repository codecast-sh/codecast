// What a publish of deploy targets may say for itself (lib/targetPublish.ts): its own machine, no commit time past what
// the server knows, and what the targets declare only from an admin. Synthetic data only.
import { beforeEach, describe, expect, test } from "bun:test";
import { publish } from "./deployTargets";
import { changedKey, publishedCommitAt } from "./lib/targetPublish";
import { BO, BO_TOKEN, ME, NOW, REPO, TARGETS, TEAM, TOKEN, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

const CLI = { name: "cli", command: "./cut.sh $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["cli/**"], ci_workflow: "runner:acme-ci", machine: "ana-mac", standby: ["box-0001"], fallback_workflow: "cut.yml", deadline: 60_000 };
const WEB = TARGETS[1];
const API = TARGETS[0];
const pub = (ctx: any, token: string, targets: any[], over: Record<string, unknown> = {}) =>
  (publish as any)._handler(ctx, { api_token: token, team_id: TEAM, repository: REPO, targets, device_id: token === TOKEN ? "ana-mac" : "bo-box", root: "/repo", ...over });
async function standing() {
  const t = await seed("admin");
  const ctx = ctxFor(t);
  await pub(ctx, TOKEN, [CLI, WEB, API]);
  return { t, ctx };
}
const row = (t: Record<string, any[]>, name: string) => t.deploy_targets.find((r) => r.name === name);

describe("a member's publish", () => {
  test("changes nothing the targets declare, adds none and retires none", async () => {
    const { t, ctx } = await standing();
    const before = structuredClone(t.deploy_targets);
    const over: Array<[Record<string, unknown>, string]> = [
      [{ fallback_workflow: "other.yml" }, "fallback_workflow"], [{ fallback_workflow: "" }, "fallback_workflow"], [{ workflow: "deploy.yml" }, "workflow"],
      [{ command: "./mine.sh" }, "command"], [{ ci_workflow: undefined }, "ci_workflow"], [{ policy: "press" }, "policy"], [{ paths: ["**"] }, "paths"],
      [{ live: { kind: "json", url: "https://dl.acme.dev/x.json", sha_field: "sha" } }, "live"], [{ rollback_inputs: { a: "b" } }, "rollback_inputs"], [{ start: "merge" }, "start"],
      [{ machine: "bo-box" }, "machine"], [{ standby: ["bo-box"] }, "standby"],
    ];
    for (const [o, key] of over) expect((await pub(ctx, BO_TOKEN, [{ ...CLI, ...o }, WEB, API])).refused).toContain(`changes cli's ${key}`);
    expect((await pub(ctx, BO_TOKEN, [CLI, WEB])).refused).toContain("leaves out backend");
    expect((await pub(ctx, BO_TOKEN, [CLI, WEB, API, { ...API, name: "extra" }])).refused).toContain("adds extra");
    expect(t.deploy_targets).toEqual(before);
  });

  test("publishing what stands, an older cast's shorter keys too, places the unpinned target on their machine and no other", async () => {
    const { t, ctx } = await standing();
    const { machine: _m, standby: _s, fallback_workflow: _f, ...older } = CLI;
    for (const cli of [CLI, older]) expect((await pub(ctx, BO_TOKEN, [cli, WEB, API])).refused).toBeUndefined();
    expect([row(t, "cli").device_id, row(t, "cli").publisher_user_id, row(t, "cli").fallback_workflow]).toEqual(["ana-mac", ME, "cut.yml"]);
    expect([row(t, "backend").device_id, row(t, "backend").publisher_user_id]).toEqual(["bo-box", BO]);
  });

  test("declares a repository's first targets, but none sent through a GitHub workflow", async () => {
    const t = await seed();
    const ctx = ctxFor(t);
    expect((await pub(ctx, BO_TOKEN, [CLI])).refused).toContain("GitHub workflow");
    expect((await pub(ctx, BO_TOKEN, [{ ...API, workflow: "deploy.yml" }])).refused).toContain("GitHub workflow");
    expect(t.deploy_targets).toEqual([]);
    expect((await pub(ctx, BO_TOKEN, [API])).targets).toEqual([{ name: "backend", changed: true }]);
  });
});

describe("any publish", () => {
  test("comes from a machine of the publisher's own", async () => {
    const { t, ctx } = await standing();
    await expect(pub(ctx, BO_TOKEN, [CLI, WEB, API], { device_id: "ana-mac" })).rejects.toThrow("Publish from a machine signed in as you");
    expect(row(t, "backend").device_id).toBe("ana-mac");
  });

  test("cannot date its commit past what the server knows, so a later one still stands over it", async () => {
    const { t, ctx } = await standing();
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
    await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }], NOW - 60_000);
    await pub(ctx, BO_TOKEN, [CLI, WEB, API], { head_sha: sha(1), head_at: NOW + 1e12 });
    expect(row(t, "backend").head_at).toBe(NOW - 90_000);
    expect((await pub(ctx, TOKEN, [CLI, WEB, API], { head_sha: sha(2), head_at: NOW - 61_000 })).refused).toBeUndefined();
    // A member's commit codecast has not read on main dates nothing.
    expect((await pub(ctx, BO_TOKEN, [CLI, WEB, API], { head_sha: sha(7), head_at: NOW })).refused).toBeUndefined();
    expect([row(t, "backend").head_sha, row(t, "backend").head_at]).toEqual([sha(2), NOW - 61_000]);
    // A row an older server stored with a date still to come stands over nothing.
    for (const r of t.deploy_targets) r.head_at = NOW + 1e12;
    expect((await pub(ctx, TOKEN, [CLI, WEB, API], { head_sha: sha(2), head_at: NOW - 61_000 })).refused).toBeUndefined();
  });
});

test("a target's key order and absent keys are no change; its commit time is the earliest known", () => {
  const r = { ...API, live: { context: "x", kind: "github-status" }, unless: undefined } as any;
  expect(changedKey({ ...API, live: { kind: "github-status", context: "x" } } as any, r)).toBeNull();
  expect(publishedCommitAt(undefined, null, 10)).toBeUndefined();
  expect([publishedCommitAt(5, null, 10), publishedCommitAt(50, null, 10), publishedCommitAt(9, { main_at: 7 } as any, 10)]).toEqual([5, 10, 7]);
});

test("a member cannot replace desktop's explicit standby with mobile's inherited list", async () => {
  const t = await seed("admin");
  const ctx = ctxFor(t);
  const repository = "codecast-sh/codecast";
  const mobile = { ...API, name: "mobile", machine: "ana-mac", standby: ["box-0001"] };
  const desktop = { ...API, name: "desktop", machine: "ana-mac" };
  await pub(ctx, TOKEN, [mobile, { ...desktop, standby: ["old-mac"] }], { repository });
  const before = structuredClone(t.deploy_targets);
  expect((await pub(ctx, BO_TOKEN, [mobile, desktop], { repository })).refused).toContain("changes desktop's standby");
  expect(t.deploy_targets).toEqual(before);
});
