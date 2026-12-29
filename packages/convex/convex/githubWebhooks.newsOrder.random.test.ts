// One pull request's GitHub deliveries, worked off in any order with some of them left over for the late sweep, end where
// GitHub says the pull request stands: its fields and the checks of its head, and what is told of its checks is so
// (ct-120903). Fixed seeds, synthetic data.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { foldChecksState } from "./lib/gitRefs";
import { githubProcessorOf } from "./lib/githubProcessors";

setDefaultTimeout(300_000);

const REPO = "acme/app";
const T0 = Date.parse("2026-12-29T10:00:00Z");
const sha = (n: number) => n.toString(16).padStart(40, "0");
const realTimeout = globalThis.setTimeout;
beforeEach(() => { globalThis.setTimeout = (() => 0) as any; });
afterEach(() => { globalThis.setTimeout = realTimeout; setSystemTime(); });

type Check = { name: string; status: string; conclusion?: string; sha: string };

/** GitHub's side of one pull request, and ours. */
async function history() {
  let now = T0;
  setSystemTime(new Date(now));
  const t = convexTest(schema, allModules);
  const { team, pr } = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const pr = await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 1012, repository: REPO, number: 12, title: "T0", body: "", state: "open", draft: false, requested_reviewers: [], labels: [],
      author_github_username: "ana", linked_session_ids: [], created_at: 0, updated_at: 0, head_ref: "ana/pr-12", base_ref: "main", head_sha: sha(1),
    });
    return { team, pr };
  });
  const truth = { head: 1, title: "T0", draft: false, reviewers: [] as string[], labels: [] as string[], state: "open" as "open" | "closed" | "merged", updated_at: T0 };
  const checks = new Map<string, Check>();
  const failed = new Set<string>();
  let n = 0;
  let runs = 0;
  const tick = (ms: number) => { now += ms; setSystemTime(new Date(now)); };
  const second = () => new Date(Math.floor(now / 1000) * 1000).toISOString();
  const ended = () => (truth.state === "open" ? null : new Date(truth.updated_at).toISOString());
  const deliver = async (event_type: string, action: string | undefined, body: Record<string, unknown>) => {
    const delivery_id = `d-${++n}`;
    await t.mutation(internal.githubWebhooks.storeWebhookEvent, {
      delivery_id, event_type, ...(action ? { action } : {}),
      payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, sender: { login: "zed", id: 5 }, ...body }),
    });
    const id = await t.run(async (ctx: any) => (await ctx.db.query("github_webhook_events").collect()).find((e: any) => e.delivery_id === delivery_id)._id);
    const p = githubProcessorOf(event_type, action);
    return async () => { if (p) await (p.run === "action" ? t.action(p.fn, { event_id: id }) : t.mutation(p.fn, { event_id: id })); };
  };
  return {
    truth, checks, tick,
    /** Change the pull request on GitHub; the delivery's job. */
    pull: (action: string, change: Partial<typeof truth> = {}, top: Record<string, unknown> = {}) => {
      const before = truth.head;
      Object.assign(truth, change, { updated_at: Date.parse(second()) });
      return deliver("pull_request", action, { ...top, ...(action === "synchronize" ? { before: sha(before), after: sha(truth.head) } : {}), pull_request: {
        id: 1012, number: 12, title: truth.title, body: `About ${truth.title}`, state: truth.state === "open" ? "open" : "closed", draft: truth.draft, merged: truth.state === "merged",
        merged_at: truth.state === "merged" ? ended() : null, closed_at: ended(), head: { ref: "ana/pr-12", sha: sha(truth.head) }, base: { ref: "main", sha: sha(99) }, user: { login: "ana", id: 6 },
        requested_reviewers: truth.reviewers.map((login) => ({ login })), labels: truth.labels.map((name) => ({ name })), assignees: [], auto_merge: null, updated_at: second(),
      } });
    },
    run: (head: number, name: string, conclusion: string, named = true) => {
      checks.set(`${head} ${name}`, { name, status: "completed", conclusion, sha: sha(head) });
      if (conclusion === "failure") failed.add(`${name} ${sha(head)}`);
      const id = ++runs;
      return deliver("check_run", "completed", { check_run: { id, name, status: "completed", conclusion, head_sha: sha(head), html_url: `https://ci/${id}`, pull_requests: named ? [{ number: 12 }] : [], app: { slug: "other-ci" }, check_suite: { id: 900 + head } } });
    },
    status: (head: number, context: string, state: string) => {
      checks.set(`${head} ${context}`, { name: context, status: state === "pending" ? "in_progress" : "completed", ...(state === "pending" ? {} : { conclusion: state }), sha: sha(head) });
      if (state === "failure") failed.add(`${context} ${sha(head)}`);
      return deliver("status", undefined, { sha: sha(head), context, state, branches: [], created_at: second(), updated_at: second() });
    },
    drain: async () => { tick(1_500); await t.mutation(internal.githubWebhooks.drainCiEvents, { repository: REPO }); },
    /** What GitHub answers now, written when the returned call runs. */
    read: () => {
      const args = { head_sha: sha(truth.head), draft: truth.draft, requested_reviewers: [...truth.reviewers], said_at: truth.updated_at, read_at: now };
      return async () => { if ((await t.run((ctx) => ctx.db.get(pr)))!.state === "open") await t.mutation(internal.prShepherd.applyMergeState, { pr_id: pr, mergeable: true, base_sha: sha(99), ...args }); };
    },
    sync: () => {
      const args = {
        title: truth.title, body: `About ${truth.title}`, state: truth.state, head_sha: sha(truth.head), draft: truth.draft, requested_reviewers: [...truth.reviewers], labels: truth.labels.map((name) => ({ name })),
        updated_at: truth.updated_at, ...(truth.state === "open" ? {} : { closed_at: truth.updated_at }), ...(truth.state === "merged" ? { merged_at: truth.updated_at } : {}),
      };
      return async () => { await t.mutation(internal.pull_requests.syncPRFromGitHub, { team_id: team, github_pr_id: 1012, repository: REPO, number: 12, author_github_username: "ana", head_ref: "ana/pr-12", base_ref: "main", assignees: [], created_at: 0, ...args }); };
    },
    sweep: async () => {
      now = Math.max(now, T0) + 3 * 60_000;
      setSystemTime(new Date(now));
      for (let pass = 0; pass < 5; pass++) { const r = await t.action(internal.lateWebhooks.sweep, {}); if (!r.events && !r.ci) return; }
      throw new Error("the sweep does not come to an end");
    },
    stands: () => t.run(async (ctx: any) => {
      const row = await ctx.db.get(pr);
      const part = (await ctx.db.query("pull_request_parts").collect()).find((p: any) => p.part === "checks");
      const shown: Check[] = (part?.checks ?? []).map(({ name, status, conclusion, sha }: any) => ({ name, status, ...(conclusion ? { conclusion } : {}), sha }));
      return {
        head: row.head_sha, title: row.title, body: row.body, draft: row.draft, reviewers: row.requested_reviewers, labels: (row.labels ?? []).map((l: any) => l.name), state: row.state,
        // A status is not written to a pull request that has ended.
        ...(row.state === "open" ? { checks: shown.sort((a, b) => a.name.localeCompare(b.name)), checks_state: row.checks_state ?? "none" } : {}),
      };
    }),
    /** What was told of the checks: failures as "name sha", and the heads told green. */
    told: async () => {
      const events: any[] = (await t.run((ctx) => ctx.db.query("external_events").collect())).filter((e: any) => e.kind === "pr_check");
      return { failed: events.filter((e) => e.meta?.conclusion === "failure").map((e) => `${e.meta.check_name} ${e.sha}`), green: events.filter((e) => e.meta?.conclusion === "success").map((e) => e.sha) };
    },
    failed,
    said: () => {
      const on = [...checks.values()].filter((c) => c.sha === sha(truth.head)).sort((a, b) => a.name.localeCompare(b.name));
      return {
        head: sha(truth.head), title: truth.title, body: truth.title === "T0" ? expect.any(String) : `About ${truth.title}`, draft: truth.draft, reviewers: truth.reviewers, labels: truth.labels, state: truth.state,
        ...(truth.state === "open" ? { checks: on, checks_state: foldChecksState(on.map((c) => ({ ...c, updated_at: 1 }))) } : {}),
      };
    },
  };
}
type History = Awaited<ReturnType<typeof history>>;

const orders = <T,>(list: T[]): T[][] => (list.length < 2 ? [list] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));

const BROUGHT: Record<string, (h: History) => Promise<() => Promise<unknown>>> = {
  "nothing else": async () => async () => {},
  "an edit": (h) => h.pull("edited", { title: "T1" }),
  "a merge state read": async (h) => h.read(),
  "a sync": async (h) => h.sync(),
};

for (const [how, bring] of Object.entries(BROUGHT)) {
  test(`two pushes and the checks of both heads, in every order, with ${how} bringing the head`, async () => {
    for (const order of orders(["push 2", "push 3", "checks", how])) for (const checksOf of [[2, 3], [3, 2]]) {
      const h = await history();
      await h.run(1, "test", "failure");
      await h.drain();
      const jobs: Record<string, () => Promise<unknown>> = {};
      jobs["push 2"] = await h.pull("synchronize", { head: 2 });
      h.tick(1_000);
      jobs["push 3"] = await h.pull("synchronize", { head: 3 });
      h.tick(1_000);
      jobs[how] = await bring(h);
      jobs.checks = async () => {
        for (const n of checksOf) {
          await h.run(n, "test", n === 3 ? "success" : "failure");
          await h.run(n, `only on ${n}`, "success");
          await (await h.status(n, "lint", n === 3 ? "success" : "failure"))();
          await h.drain();
        }
      };
      for (const step of order) await jobs[step]();
      expect({ order, checksOf, ...(await h.stands()) }).toEqual({ order, checksOf, ...h.said() });
    }
  });
}

/** The same numbers for the same seed (mulberry32). */
const numbers = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
};

async function randomHistory(seed: number): Promise<void> {
  const next = numbers(seed);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  const h = await history();
  const { truth } = h;
  const later: (() => Promise<unknown>)[] = [];
  const log: string[] = [];
  let pushes = 0;
  let commits = 1;
  for (let step = 0; step < 14; step++) {
    // Several things happen within one of GitHub's seconds.
    h.tick(pick([10, 10, 400, 1_100]));
    const what = truth.state === "open" ? pick(["push", "push", "edit", "label", "draft", "reviewer", "check", "check", "check", "status", "status", "end", "read", "sync"])
      : truth.state === "closed" ? pick(["reopen", "reopen", "edit", "label", "sync"]) : pick(["edit", "label", "sync"]);
    const on = 1 + Math.floor(next() * commits);
    let job: () => Promise<unknown>;
    if (what === "push") {
      // Now and then one that puts an earlier commit back.
      const back = 1 + Math.floor(next() * commits);
      job = await h.pull("synchronize", { head: next() < 0.25 && back !== truth.head ? back : ++commits });
      pushes++;
    }
    else if (what === "edit") job = await h.pull("edited", { title: `T${step + 1}` });
    else if (what === "label") job = await h.pull("labeled", { labels: [...truth.labels, `l${step}`] });
    else if (what === "draft") job = await h.pull(truth.draft ? "ready_for_review" : "converted_to_draft", { draft: !truth.draft });
    else if (what === "reviewer") job = truth.reviewers.length ? await h.pull("review_request_removed", { reviewers: [] }) : await h.pull("review_requested", { reviewers: ["bob"] }, { requested_reviewer: { login: "bob" } });
    else if (what === "check") job = await h.run(on, pick(["test", "build"]), pick(["success", "failure"]), next() < 0.7);
    else if (what === "status") job = await h.status(on, pick(["lint", "types"]), pick(["pending", "success", "failure"]));
    else if (what === "end") job = await h.pull("closed", { state: pick(["closed", "closed", "merged"] as const) });
    else if (what === "reopen") job = await h.pull("reopened", { state: "open" });
    else job = what === "read" ? h.read() : h.sync();
    // On time, later than what follows it, or never: then the sweep takes it. The first two pushes are always left over.
    const fate = what === "push" && pushes <= 2 ? "lost" : pick(["now", "later", "lost"]);
    log.push(`${what}${what === "check" || what === "status" ? ` on ${on}` : ""} ${fate}`);
    if (fate === "now") await job();
    if (fate === "later") later.splice(Math.floor(next() * (later.length + 1)), 0, job);
    if (later.length && next() < 0.3) await later.shift()!();
    if (next() < 0.4) await h.drain();
  }
  for (const job of later) await job();
  await h.sweep();
  expect({ seed, log, ...(await h.stands()) }).toEqual({ seed, log, ...h.said() });
  // No failure is told of a commit it did not happen on. How the last head stands was told, unless the pull request ended on the way.
  const told = await h.told();
  expect({ seed, log, wrong: told.failed.filter((f) => !h.failed.has(f)) }).toEqual({ seed, log, wrong: [] });
  if (log.some((l) => l.startsWith("end"))) return;
  const on = [...h.checks.values()].filter((c) => c.sha === sha(truth.head));
  const missed = on.filter((c) => c.conclusion === "failure" && !told.failed.includes(`${c.name} ${c.sha}`)).map((c) => c.name);
  if (on.length && on.every((c) => c.conclusion === "success") && !told.green.includes(sha(truth.head))) missed.push("green");
  expect({ seed, log, missed }).toEqual({ seed, log, missed: [] });
}

// NEWS_ORDER_SEEDS runs more of them after a change to the order of news.
const SEEDS = Number(process.env.NEWS_ORDER_SEEDS) || 600;
const GROUPS = 6;
for (let group = 0; group < GROUPS; group++) {
  test(`random histories end where GitHub says, ${group + 1} of ${GROUPS}`, async () => {
    for (let seed = group; seed < SEEDS; seed += GROUPS) await randomHistory(seed);
  });
}
