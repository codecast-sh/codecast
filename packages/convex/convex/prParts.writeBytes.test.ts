import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { applyMergeState, ensureShepherdTask } from "./prShepherd";
import { processCheckRunEvent } from "./githubWebhooks";
import { movePartsOffRows, updatePRCommits } from "./pull_requests";
import { api } from "./_generated/api";
import { getPullRequest } from "./lib/prParts";

setDefaultTimeout(120_000);

// What a write costs against Convex's write limit: every insert, patch or
// replace stores the document's whole new version, so the bytes written are
// the size of the document each write leaves behind.
type Write = { table: string; bytes: number };
const size = (doc: unknown) => Buffer.byteLength(JSON.stringify(doc));

function metered(ctx: any, writes: Write[]) {
  const record = async (id: any) => {
    const doc = await ctx.db.get(id);
    if (doc) writes.push({ table: tableOf(doc, id), bytes: size(doc) });
  };
  const tableOf = (doc: any, id: any) => ("part" in doc && "pr_id" in doc ? "pull_request_parts" : ctx.db.normalizeId("pull_requests", id) ? "pull_requests" : "other");
  const db = new Proxy(ctx.db, {
    get(target, key) {
      if (key === "insert") return async (table: string, doc: any) => { const id = await target.insert(table, doc); await record(id); return id; };
      if (key === "patch" || key === "replace") return async (id: any, value: any) => { await target[key](id, value); await record(id); };
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...ctx, db };
}

const HEAD = "abcdef1234567890abcdef1234567890abcdef12";
const BASE = "1111111111111111111111111111111111111111";

// A pull request the size prod measured (110 to 185 KB): 60 files with their
// patches, 40 commits, 40 checks.
const heavyFields = () => ({
  files: Array.from({ length: 60 }, (_, i) => ({
    filename: `packages/web/components/feature/File${i}.tsx`, status: "modified", additions: 40, deletions: 12, changes: 52,
    patch: `@@ -1,12 +1,40 @@\n${"+  const value = computeSomethingUseful(input, options);\n".repeat(40)}`,
  })),
  commits: Array.from({ length: 40 }, (_, i) => ({
    sha: `${i}`.padStart(40, "c"), message: `fix(web): commit ${i} with a realistic subject line\n\nAnd a body that explains it.`,
    author_login: "ashot", author_name: "Ashot", committed_at: 1_760_000_000_000 + i, url: `https://github.com/codecast-sh/codecast/commit/${i}`,
  })),
  checks: Array.from({ length: 40 }, (_, i) => ({
    name: `test (shard ${i})`, status: "completed", conclusion: "success", url: `https://github.com/codecast-sh/codecast/actions/runs/1/job/${i}`,
    updated_at: 1_760_000_000_000, external_id: `${1000 + i}`, suite_id: "900", event: "pull_request", app: "github-actions",
  })),
  behind_by: 2,
  base_sha: BASE,
});

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    const team = await ctx.db.insert("teams", { name: "Team", invite_code: "TEAM1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1 } as any);
    const pr = await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 4242, repository: "codecast-sh/codecast", number: 12, title: "Make pushes first class",
      body: "A body.\n".repeat(200), state: "open", author_github_username: "ashot", head_ref: "ct-1", base_ref: "main", head_sha: HEAD,
      linked_session_ids: [], created_at: 1, updated_at: 2, mergeable: true, mergeable_state: "behind", checks_state: "success",
      shepherd_state: "behind", ...heavyFields(),
    } as any);
    return { user, team, pr };
  });
  return { t, ...ids };
}

const sum = (writes: Write[], table?: string) => writes.filter((w) => !table || w.table === table).reduce((n, w) => n + w.bytes, 0);

async function measure(t: any, run: (ctx: any) => Promise<unknown>): Promise<Write[]> {
  const writes: Write[] = [];
  await t.run(async (ctx: any) => { await run(metered(ctx, writes)); });
  return writes;
}

const checkRunEvent = (ctx: any, id: number, conclusion: string) => ctx.db.insert("github_webhook_events", {
  delivery_id: `d${id}`, event_type: "check_run", action: "completed", processed: false, created_at: 0,
  payload: JSON.stringify({
    repository: { full_name: "codecast-sh/codecast" },
    check_run: { id, name: `test (shard ${id})`, status: "completed", conclusion, head_sha: HEAD, pull_requests: [{ number: 12 }], check_suite: { id: 900 }, app: { slug: "github-actions" } },
  }),
});

describe("pull request writes touch only the part that moved (ct-101301)", () => {
  test("bytes per call: merge-state sweep and CI delivery, before and after the move", async () => {
    const { t, pr } = await setup();
    // Before: the row carries every field, so each patch rewrote all of it.
    const before = await t.run(async (ctx) => size(await ctx.db.get(pr)));
    expect(before).toBeGreaterThan(100_000);

    const moving = await measure(t, (ctx) => (movePartsOffRows as any)._handler(ctx, { pageSize: 10, dryRun: false }));
    const row = await t.run(async (ctx) => size(await ctx.db.get(pr)));

    // A sweep after a push to main: behind_by and base_sha move, nothing else.
    const sweep = await measure(t, (ctx) => (applyMergeState as any)._handler(ctx, {
      pr_id: pr, mergeable: true, mergeable_state: "behind", head_sha: HEAD, base_sha: "2".repeat(40), behind_by: 3,
    }));
    // A CI delivery: one more passing check, the folded state stays "success".
    const ci = await measure(t, async (ctx) => {
      const event = await checkRunEvent(ctx, 2001, "success");
      return (processCheckRunEvent as any)._handler(ctx, { event_id: event });
    });

    console.log(JSON.stringify({
      before_bytes_per_write: before,
      one_time_move_bytes: sum(moving),
      slim_row_bytes: row,
      sweep_bytes: { pull_requests: sum(sweep, "pull_requests"), pull_request_parts: sum(sweep, "pull_request_parts") },
      ci_bytes: { pull_requests: sum(ci, "pull_requests"), pull_request_parts: sum(ci, "pull_request_parts") },
    }));

    expect(sum(sweep, "pull_requests")).toBe(0);
    expect(sum(sweep, "pull_request_parts")).toBeLessThan(300);
    expect(sum(ci, "pull_requests")).toBe(0);
    expect(sum(ci, "pull_request_parts")).toBeLessThan(15_000);
    expect(sum(ci, "pull_request_parts")).toBeLessThan(before / 10);

    const full = await t.run(async (ctx) => getPullRequest(ctx, pr));
    expect(full!.behind_by).toBe(3);
    expect(full!.base_sha).toBe("2".repeat(40));
    expect(full!.checks).toHaveLength(41);
    expect(full!.files).toHaveLength(60);
    expect(full!.commits).toHaveLength(40);
  });

  test("a sweep on a row from before the move moves it once, then writes only the merge part", async () => {
    const { t, pr } = await setup();
    const first = await measure(t, (ctx) => (applyMergeState as any)._handler(ctx, { pr_id: pr, mergeable: true, mergeable_state: "behind", behind_by: 5 }));
    expect(sum(first, "pull_requests")).toBeGreaterThan(0);
    const raw = await t.run(async (ctx) => ctx.db.get(pr));
    for (const field of ["files", "commits", "checks", "behind_by", "base_sha"]) expect(field in raw!).toBe(false);

    const second = await measure(t, (ctx) => (applyMergeState as any)._handler(ctx, { pr_id: pr, mergeable: true, mergeable_state: "behind", behind_by: 6 }));
    expect(second.map((w) => w.table)).toEqual(["pull_request_parts"]);
    const full = await t.run(async (ctx) => getPullRequest(ctx, pr));
    expect(full!.behind_by).toBe(6);
    expect(full!.checks).toHaveLength(40);
  });

  test("a check that moves the folded state writes the slim row too, never the parts it did not touch", async () => {
    const { t, pr } = await setup();
    await t.run(async (ctx) => (movePartsOffRows as any)._handler(ctx, { dryRun: false }));
    const writes = await measure(t, async (ctx) => {
      const event = await checkRunEvent(ctx, 3001, "failure");
      return (processCheckRunEvent as any)._handler(ctx, { event_id: event });
    });
    const prWrites = writes.filter((w) => w.table !== "other");
    expect(prWrites.filter((w) => w.table === "pull_request_parts")).toHaveLength(1);
    expect(sum(prWrites, "pull_requests")).toBeLessThan(5_000);
    const full = await t.run(async (ctx) => getPullRequest(ctx, pr));
    expect(full!.checks_state).toBe("failure");
    expect(full!.shepherd_state).toBe("behind");
  });

  test("reads keep their shape before, during and after the move", async () => {
    const { t, user, pr } = await setup();
    const asUser = t.withIdentity({ subject: `${user}|session` });
    const legacy: any = await asUser.query(api.pull_requests.getPRByNumber, { repository: "codecast-sh/codecast", number: 12 });
    await t.run(async (ctx) => (movePartsOffRows as any)._handler(ctx, { dryRun: false }));
    const moved: any = await asUser.query(api.pull_requests.getPRByNumber, { repository: "codecast-sh/codecast", number: 12 });
    for (const field of ["files", "commits", "checks", "behind_by", "base_sha"]) expect(moved[field]).toEqual(legacy[field]);

    const list: any[] = await asUser.query(api.pull_requests.getPRsForTimeline, {});
    expect(list[0]._id).toBe(pr);
    expect(list[0].behind_by).toBe(2);
    expect(list[0].files).toBeUndefined();
    expect(list[0].checks).toBeUndefined();
  });
  test("a commit sync on a row from before the move replaces the row's commits, never hides behind them", async () => {
    const { t, pr } = await setup();
    const commits = [{ sha: "d".repeat(40), message: "the only commit" }];
    await t.run(async (ctx) => (updatePRCommits as any)._handler(ctx, { pr_id: pr, commits }));
    const raw = await t.run(async (ctx) => ctx.db.get(pr));
    expect("commits" in raw!).toBe(false);
    const full = await t.run(async (ctx) => getPullRequest(ctx, pr));
    expect(full!.commits).toEqual(commits);
    expect(full!.commits_count).toBe(1);
    expect(full!.files).toHaveLength(60);
  });
  test("the bound shepherd prompt still names failing checks and how far behind, once the parts have moved", async () => {
    const { t, user, pr } = await setup();
    const taskId = await t.run(async (ctx: any) => {
      const row = await ctx.db.get(pr);
      await ctx.db.patch(pr, { checks: row.checks.map((c: any, i: number) => (i === 0 ? { ...c, conclusion: "failure" } : c)) });
      await (movePartsOffRows as any)._handler(ctx, { dryRun: false });
      const conv = await ctx.db.insert("conversations", { user_id: user, title: "Shepherd", project_path: "/repo", status: "active", started_at: 1, updated_at: 1 } as any);
      await ctx.db.patch(pr, { shepherd_enabled: true, shepherd_conversation_id: conv });
      const raw = await ctx.db.get(pr);
      expect("checks" in raw).toBe(false);
      return ensureShepherdTask(ctx, raw);
    });
    const task: any = await t.run(async (ctx: any) => ctx.db.get(taskId));
    expect(task.prompt).toContain("## Failing checks");
    expect(task.prompt).toContain("test (shard 0) (pull_request): failure");
    expect(task.prompt).toContain("2 commits behind");
  });
});
