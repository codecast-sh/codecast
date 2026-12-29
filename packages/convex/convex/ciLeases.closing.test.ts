// Which queued landing requests end by themselves, unrun, under convex-test: the landing's branch was deleted, the flow
// run that asked for it ended, or the same run asked for a newer commit of it. A request somebody still wants stays,
// whatever order things happen in, and one closed here queues again on a plain request. Synthetic data only.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { leaseStatusOf } from "./ciStatus";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const [A, B, C] = ["ab", "cd", "ef"].map((c) => c.repeat(20)) as [string, string, string];
const T0 = Date.parse("2026-12-28T10:00:00Z");
const SEC = 1000;
const TOKEN = "tok-closing";
const at = (s: number) => setSystemTime(new Date(T0 + s * SEC));

beforeEach(() => at(0));
afterEach(() => { setSystemTime(); });

async function world() {
  const t = convexTest(schema, allModules);
  const { host, team } = await t.run(async (ctx: any) => {
    const host = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" });
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "member", joined_at: 1 });
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team });
    await ctx.db.insert("ci_pools", { workspace: `team:${team}`, team_id: team, repository: REPO, branch: "main", lanes: ["darwin", "linux"], last_host: "h1", registered_at: 1, updated_at: 1 });
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TOKEN)))).map((b) => b.toString(16).padStart(2, "0")).join("");
    await ctx.db.insert("api_tokens", { user_id: host, token_hash: hash, name: "t", created_at: 1, last_used_at: Date.now() });
    return { host, team };
  });
  const as = t.withIdentity({ subject: `${host}|session` });
  const run = (over: Record<string, unknown> = {}): Promise<string> => t.run(async (ctx: any) => String(await ctx.db.insert("workflow_runs", { user_id: host, workspace: `team:${team}`, team_id: team, workflow_name: "change", status: "running", node_statuses: [], created_at: 1, updated_at: 1, ...over })));
  const request = (sha: string, run_id?: string, o: { landing?: string; lane?: "linux" | "darwin"; again?: boolean } = {}) =>
    as.mutation(api.ciLeases.request, { repository: REPO, sha, landing: o.landing ?? "land/x", ...(run_id ? { run_id } : {}), ...(o.lane ? { lane: o.lane } : {}), ...(o.again ? { again: true } : {}) });
  /** The run's own runner reports it over. */
  const end = (run_id: string, run_status: "completed" | "failed" = "completed", fail_reason?: string) =>
    t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: run_id as any, current_node_id: "exit", run_status, ...(fail_reason ? { fail_reason } : {}) } as any);
  const cancel = (run_id: string) => t.mutation(api.workflow_runs.cancelFromCli, { api_token: TOKEN, run_id: run_id as any });
  const deliver = (event_type: string, payload: Record<string, unknown>, action?: string) =>
    t.mutation(internal.githubWebhooks.storeWebhookEvent, { delivery_id: `d-${crypto.randomUUID()}`, event_type, ...(action ? { action } : {}), payload: JSON.stringify({ sender: { login: "ana" }, ...payload, repository: { full_name: REPO, default_branch: "main", ...(payload.repository as object) } }) });
  /** GitHub reports `branch` deleted `s` seconds in: a push delivery with the time in repository.pushed_at. */
  const deleted = (branch: string, s: number, before = A) => deliver("push", { ref: `refs/heads/${branch}`, before, after: "0".repeat(40), deleted: true, commits: [], repository: { pushed_at: T0 / SEC + s } });
  const opened = (sha: string, ref: string, action = "opened") => deliver("pull_request", { pull_request: { id: 1, number: 7, title: "x", state: "open", html_url: "https://github.com/acme/app/pull/7", user: { login: "ana" }, base: { ref: "main" }, head: { sha, ref, repo: { full_name: REPO } } } }, action);
  const claim = (sha: string) => as.mutation(api.ciLeases.claim, { repository: REPO, sha, lane: "linux", event: "pull_request", host: "h1", run_id: `r-${sha.slice(0, 2)}` });
  const giveBack = (sha: string) => as.mutation(api.ciLeases.release, { repository: REPO, sha, lane: "linux", event: "pull_request", host: "h1", run_id: `r-${sha.slice(0, 2)}` });
  const row = (sha: string, lane = "linux"): Promise<any> => t.run(async (ctx: any) => (await ctx.db.query("ci_leases").collect()).find((r: any) => r.sha === sha && r.lane === lane));
  const state = async (sha: string, lane = "linux") => { const r = await row(sha, lane); return r.status === "done" ? r.conclusion : r.status; };
  const waiting = async (): Promise<string[]> => (await as.query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases.map((l: any) => l.sha);
  const posts = (): Promise<number> => t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes("postLease")).length);
  return { t, as, team, run, request, end, cancel, deliver, deleted, opened, claim, giveBack, row, state, waiting, posts };
}

const GONE = "superseded: its branch land/x was deleted";
const ENDED = "superseded: the run that asked for it ended";
const CANCELLED = "superseded: the run that asked for it was cancelled";

describe("the landing's branch is deleted on GitHub", () => {
  test("its queued requests end on every lane, as superseded and never a pass; another branch's stay", async () => {
    const w = await world();
    await w.request(A);
    await w.request(A, undefined, { lane: "darwin" });
    await w.request(B, undefined, { landing: "land/xy" });
    const before = await w.posts();
    at(20);
    await w.deleted("land/x", 10);
    expect([await w.state(A), await w.state(A, "darwin"), await w.state(B)]).toEqual([GONE, GONE, "queued"]);
    expect(await w.posts()).toBe(before + 2);
    expect(leaseStatusOf(await w.row(A), "acme-ci").state).toBe("error");
    expect(await w.waiting()).toEqual([B]);
  });

  test("a pull request's head ends with its branch, and queues again when the pull request is reopened", async () => {
    const w = await world();
    await w.opened(A, "land/x");
    at(20);
    await w.deleted("land/x", 10);
    expect([await w.state(A), await w.state(A, "darwin")]).toEqual([GONE, GONE]);
    at(30);
    await w.opened(A, "land/x", "reopened");
    expect([await w.state(A), await w.state(A, "darwin")]).toEqual(["queued", "queued"]);
  });

  test("a running one goes on, and one its host gives back afterwards is the next host's to refuse", async () => {
    const w = await world();
    await w.request(A);
    await w.claim(A);
    at(20);
    await w.deleted("land/x", 10);
    expect(await w.state(A)).toBe("running");
    await w.giveBack(A);
    expect(await w.state(A)).toBe("queued");
  });

  test("a fork's head on a branch of the same name stays", async () => {
    const w = await world();
    await w.t.mutation(internal.ciLeases.enqueueFork, { team_id: w.team, repository: REPO, sha: A, landing: "land/x", pr: 7 });
    at(20);
    await w.deleted("land/x", 10);
    expect(await w.state(A)).toBe("queued");
  });

  test("a delivery that comes late, twice, or without its time closes nothing asked for since the branch was made again", async () => {
    const w = await world();
    await w.request(A);
    at(20);
    // Deleted at 10, made again, and asked for at 20: the same commit is still queued from before, a new one is not.
    await w.request(B);
    at(30);
    await w.deleted("land/x", 10);
    await w.deleted("land/x", 10);
    expect([await w.state(A), await w.state(B)]).toEqual([GONE, "queued"]);
    // The closed commit asked for again on the branch made again: a repeat of the old delivery leaves it.
    await w.request(A);
    await w.deleted("land/x", 10);
    expect(await w.state(A)).toBe("queued");
    await w.deliver("push", { ref: "refs/heads/land/x", before: A, after: "0".repeat(40), deleted: true, commits: [] });
    expect([await w.state(A), await w.state(B)]).toEqual(["queued", "queued"]);
  });

  test("a request asked for again on the new branch while still queued from the old one counts from then", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    at(20);
    await w.request(A, run);
    at(30);
    await w.deleted("land/x", 10);
    expect(await w.state(A)).toBe("queued");
    // Its place in the line is still the one it had.
    expect((await w.row(A)).queued_at).toBe(T0);
  });

  test("one commit asked for on two branches ends only when the last of them goes", async () => {
    const w = await world();
    const [one, two] = [await w.run(), await w.run()];
    await w.request(A, one);
    await w.request(A, two, { landing: "land/y" });
    at(20);
    await w.deleted("land/y", 10);
    expect(await w.row(A)).toMatchObject({ status: "queued", landing: "land/x" });
    await w.deleted("land/x", 11);
    expect(await w.state(A)).toBe(GONE);

    const v = await world();
    await v.request(B, one);
    await v.request(B, two, { landing: "land/y" });
    at(40);
    await v.deleted("land/x", 30);
    expect(await v.row(B)).toMatchObject({ status: "queued", landing: "land/y" });
  });

  test("a second branch it was asked for on while running holds it once its host gives it back", async () => {
    const w = await world();
    const [one, two] = [await w.run(), await w.run()];
    await w.request(A, one);
    await w.claim(A);
    await w.request(A, two, { landing: "land/y" });
    expect(await w.row(A)).toMatchObject({ status: "running", landing: "land/x" });
    await w.giveBack(A);
    at(20);
    await w.deleted("land/x", 10);
    expect(await w.row(A)).toMatchObject({ status: "queued", landing: "land/y" });
  });

  test("the pool's own branch, a tag, and a deletion in a repository without a pool close nothing", async () => {
    const w = await world();
    await w.request(A);
    at(20);
    await w.deleted("main", 10);
    await w.deliver("push", { ref: "refs/tags/land/x", before: A, after: "0".repeat(40), deleted: true, repository: { pushed_at: T0 / SEC + 10 } });
    await w.deliver("push", { ref: "refs/heads/land/x", before: A, after: "0".repeat(40), deleted: true, repository: { full_name: "acme/other", pushed_at: T0 / SEC + 10 } });
    expect(await w.state(A)).toBe("queued");
  });
});

describe("the run that asked for it ends", () => {
  test("completed: its queued requests end; a live run's, and one it has running, stay", async () => {
    const w = await world();
    const [mine, other] = [await w.run(), await w.run()];
    await w.request(A, mine);
    await w.request(B, other, { landing: "land/y" });
    await w.request(C, mine, { landing: "land-probe/x/1" });
    await w.claim(C);
    await w.end(mine);
    expect([await w.state(A), await w.state(B), await w.state(C)]).toEqual([ENDED, "queued", "running"]);
  });

  test("cancelled: the same, and it says so", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    await w.cancel(run);
    expect(await w.state(A)).toBe(CANCELLED);
  });

  test("failed, paused, or completed with its merge left to a person: it can come back, so they stay", async () => {
    const w = await world();
    const [failed, left, paused] = [await w.run(), await w.run({ node_statuses: [{ node_id: "merge", status: "completed", result_preview: "merge left to a person: the switch is off" }] }), await w.run({ status: "paused" })];
    await w.request(A, failed);
    await w.request(B, left, { landing: "land/y" });
    await w.request(C, paused, { landing: "land/z" });
    await w.end(failed, "failed", "the hand crashed");
    await w.end(left);
    expect([await w.state(A), await w.state(B)]).toEqual(["queued", "queued"]);
    // Resumed and then completed, it is over.
    await w.t.run((ctx: any) => ctx.db.patch(failed, { status: "running", fail_reason: undefined }));
    await w.end(failed);
    expect([await w.state(A), await w.state(C)]).toEqual([ENDED, "queued"]);
  });

  test("a second live run waits on it too: it stays, as that run's, until that one ends as well", async () => {
    for (const order of ["first", "last"] as const) {
      const w = await world();
      const [one, two] = [await w.run(), await w.run()];
      await w.request(A, one);
      await w.request(A, two);
      const [ends, stays] = order === "first" ? [one, two] : [two, one];
      await w.end(ends);
      expect([await w.state(A), (await w.row(A)).asked_run_id]).toEqual(["queued", stays]);
      await w.end(stays);
      expect(await w.state(A)).toBe(ENDED);
    }
  });

  test("a second run that failed may come back, and one that was cancelled does not", async () => {
    const w = await world();
    const [one, failed, two, cancelled] = [await w.run(), await w.run(), await w.run(), await w.run()];
    await w.request(A, failed);
    await w.request(A, one);
    await w.request(B, cancelled, { landing: "land/y" });
    await w.request(B, two, { landing: "land/y" });
    await w.end(failed, "failed", "the hand crashed");
    await w.cancel(cancelled);
    await w.end(one);
    await w.end(two);
    expect([await w.state(A), await w.state(B)]).toEqual(["queued", ENDED]);
  });

  test("somebody without a run asked for it as well, before or after: it stays", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A);
    await w.request(A, run);
    await w.request(B, run, { landing: "land/y" });
    await w.request(B, undefined, { landing: "land/y" });
    await w.request(C, run, { landing: "land/z" });
    await w.opened(C, "land/z");
    await w.end(run);
    expect([await w.state(A), await w.state(B), await w.state(C)]).toEqual(["queued", "queued", "queued"]);
  });

  test("asked for after the run ended: nobody closes it", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    await w.end(run);
    await w.request(A);
    await w.end(run);
    expect(await w.state(A)).toBe("queued");
  });

  test("a request from before the askers were kept, or one that names no run codecast has, stays", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    await w.t.run(async (ctx: any) => { const r = (await ctx.db.query("ci_leases").collect())[0]; await ctx.db.patch(r._id, { askers: undefined }); });
    await w.request(B, "not-a-run", { landing: "land/y" });
    await w.request(B, run, { landing: "land/y" });
    await w.end(run);
    expect([await w.state(A), await w.state(B)]).toEqual(["queued", "queued"]);
  });
});

describe("the same run asks for a newer commit of the landing", () => {
  const MOVED = `superseded: the same run asked for ${B.slice(0, 10)} on land/x since`;
  test("the older one ends; its probes on other branches and its other lane stay", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    await w.request(A, run, { lane: "darwin" });
    await w.request(C, run, { landing: "land-probe/x/1" });
    await w.request(B, run);
    expect([await w.state(A), await w.state(A, "darwin"), await w.state(C), await w.state(B)]).toEqual([MOVED, "queued", "queued", "queued"]);
  });

  test("another run's, one another live run waits on, one a pull request brought, and a running one stay", async () => {
    const w = await world();
    const [run, other] = [await w.run(), await w.run()];
    await w.request(A, other);
    await w.request(B, run);
    expect(await w.state(A)).toBe("queued");

    const x = await world();
    const [r, o] = [await x.run(), await x.run()];
    await x.request(A, o);
    await x.request(A, r);
    await x.opened(C, "land/x");
    await x.request(C, r);
    await x.request(B, r);
    expect([await x.state(A), await x.state(C)]).toEqual(["queued", "queued"]);

    const y = await world();
    const z = await y.run();
    await y.request(A, z);
    await y.claim(A);
    await y.request(B, z);
    expect(await y.state(A)).toBe("running");
  });

  test("an older head whose newer commit nobody asked for stays, and asking for the older one again closes nothing", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    await w.deliver("push", { ref: "refs/heads/land/x", before: A, after: B, commits: [{ id: B, message: "b", distinct: true }] });
    expect(await w.state(A)).toBe("queued");
    await w.request(B, run);
    expect(await w.state(A)).toBe(MOVED);
    // A late repeat of the first request: both wait rather than the newer one closing.
    await w.request(A, run);
    expect([await w.state(A), await w.state(B)]).toEqual(["queued", "queued"]);
  });
});

describe("asking again for a request that was closed unrun", () => {
  test("a plain request queues it afresh, an older CLI's without a run too, and the next host gets it", async () => {
    const w = await world();
    const [one, two] = [await w.run(), await w.run()];
    await w.request(A, one);
    await w.end(one);
    expect(await w.waiting()).toEqual([]);
    at(50);
    expect(await w.request(A, two)).toMatchObject({ requested: true, status: "requested", conclusion: null, lease: { asked_run_id: two } });
    expect(await w.row(A)).toMatchObject({ status: "queued", attempts: 0, queued_at: T0 + 50 * SEC });
    await w.end(two);
    expect(await w.state(A)).toBe(ENDED);
    // `cast ci request <sha> --landing <branch>` as a CLI from before run_id sends it.
    expect(await w.request(A)).toMatchObject({ requested: true, status: "requested" });
    expect(await w.waiting()).toEqual([A]);
    expect(await w.claim(A)).toMatchObject({ claimed: true });
  });

  test("a finished run still stands on a plain request, one queued again from a closed one included", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    await w.end(run);
    await w.request(A);
    await w.claim(A);
    await w.as.mutation(api.ciLeases.finish, { repository: REPO, sha: A, lane: "linux", event: "pull_request", host: "h1", run_id: `r-${A.slice(0, 2)}`, conclusion: "failure" });
    expect(await w.request(A)).toMatchObject({ requested: false, status: "completed", conclusion: "failure" });
  });

  test("asked for again with --again, it is no longer known to be only its runs'", async () => {
    const w = await world();
    const run = await w.run();
    await w.request(A, run);
    await w.end(run);
    await w.request(A, undefined, { again: true });
    expect(await w.state(A)).toBe("queued");
    await w.request(A, run);
    await w.end(run);
    expect(await w.state(A)).toBe("queued");
  });
});

/**
 * Everything above in random orders, against a plain model: who asked for which commit on which branch and may still
 * need it. A run stops needing one when it is over, when it asks for a commit new to the queue on the same branch, when
 * the branch is deleted, or when the commit got its verdict. A closed request must be one nobody in the model needs.
 */
test("in any order of requests, ends, resumes, claims and deletions, no request somebody still needs is closed", async () => {
  // A small seeded generator, so a failure names the sequence that gave it.
  const random = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const SHAS = [A, B, C, "12".repeat(20)], BRANCHES = ["land/x", "land/y"];
  let closings = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const next = random(seed * 7919);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
    const w = await world();
    const runs = [await w.run(), await w.run(), await w.run()];
    const over = new Set<string>(), failed = new Set<string>(), known = new Set<string>();
    let wants: Array<{ sha: string; branch: string; by: string }> = [];
    const log: string[] = [];
    for (let i = 1; i <= 25; i++) {
      at(i * 10);
      const act = pick(["ask", "ask", "ask", "ask", "end", "cancel", "fail", "resume", "claim", "giveBack", "finish", "delete", "lateDelete"] as const);
      const sha = pick(SHAS), branch = pick(BRANCHES), run = pick(runs);
      const live = !over.has(run) && !failed.has(run);
      if (act === "ask") {
        const by = next() < 0.15 ? "hand" : run;
        if (by !== "hand" && !live) continue;
        if (await w.row(sha).then((r) => r?.status === "done" && !r.closed_unrun)) continue;
        await w.request(sha, by === "hand" ? undefined : by, { landing: branch });
        if (!known.has(sha)) wants = wants.filter((x) => !(x.by === by && by !== "hand" && x.branch === branch));
        known.add(sha);
        wants.push({ sha, branch, by });
        log.push(`${i} ask ${sha.slice(0, 2)} ${branch} ${by === "hand" ? by : runs.indexOf(by)}`);
        expect(["queued", "running"]).toContain((await w.row(sha)).status);
      } else if (act === "end" || act === "cancel") {
        if (!live) continue;
        await (act === "end" ? w.end(run) : w.cancel(run));
        over.add(run);
        wants = wants.filter((x) => x.by !== run);
        log.push(`${i} ${act} ${runs.indexOf(run)}`);
      } else if (act === "fail") {
        if (!live) continue;
        await w.end(run, "failed", "the hand crashed");
        failed.add(run);
        log.push(`${i} fail ${runs.indexOf(run)}`);
      } else if (act === "resume") {
        if (!failed.delete(run)) continue;
        await w.t.run((ctx: any) => ctx.db.patch(run, { status: "running", fail_reason: undefined }));
        log.push(`${i} resume ${runs.indexOf(run)}`);
      } else if (act === "delete" || act === "lateDelete") {
        // A late one names a time before everything asked for in this step and the one before it.
        const when = act === "delete" ? i * 10 : (i - 2) * 10 + 5;
        const kept = new Set<string>(await w.t.run(async (ctx: any) => (await ctx.db.query("ci_leases").collect()).filter((r: any) => (r.asked_at ?? r.queued_at) >= T0 + when * SEC).map((r: any) => r.sha)));
        await w.deleted(branch, when);
        wants = wants.filter((x) => x.branch !== branch || kept.has(x.sha));
        log.push(`${i} ${act} ${branch}`);
      } else {
        const status = known.has(sha) ? (await w.row(sha)).status : null;
        if (act === "claim" && status === "queued") await w.claim(sha);
        else if (act === "giveBack" && status === "running") await w.giveBack(sha);
        else if (act === "finish" && status === "running") {
          await w.as.mutation(api.ciLeases.finish, { repository: REPO, sha, lane: "linux", event: "pull_request", host: "h1", run_id: `r-${sha.slice(0, 2)}`, conclusion: "success" });
          wants = wants.filter((x) => x.sha !== sha);
        } else continue;
        log.push(`${i} ${act} ${sha.slice(0, 2)}`);
      }
      for (const s of known) {
        const r = await w.row(s);
        if (!r.closed_unrun) continue;
        closings++;
        expect({ seed, log, sha: s.slice(0, 2), needed: wants.filter((x) => x.sha === s) }).toEqual({ seed, log, sha: s.slice(0, 2), needed: [] });
        expect(r).toMatchObject({ status: "done", conclusion: expect.stringMatching(/^superseded: /) });
      }
    }
  }
  expect(closings).toBeGreaterThan(50);
});
