// A push stored after what followed it: it was held back while the backend was full, or sent again
// (githubMissedDeliveries). It takes the place it was pushed in: in main's order, and among a task's own changes.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { recordDeployMarker } from "./deploys";
import { pushTime } from "./githubPrPayload";
import { changeStands } from "./lib/unlandedChange";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const REPO = "acme/app";
let worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
  setSystemTime();
});

const at = (time: string) => Date.parse(`2026-12-22T${time}Z`);
const head = (k: number) => `${k}`.repeat(40);

async function world() {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const { team, task } = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" });
    await ctx.db.insert("github_app_installations", { team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: user });
    const task = await ctx.db.insert("tasks", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "ct-77", title: "T", status: "open", priority: "medium", task_type: "task", source: "human", created_at: 1, updated_at: 1 });
    return { team, task };
  });
  let n = 0;
  /** A push heard at `arrives`; `repository.pushed_at` is GitHub's, in whole seconds. */
  const send = async (arrives: string, pushed: string, payload: Record<string, any>) => {
    setSystemTime(at(arrives));
    const event_id = await t.run((ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${++n}`, event_type: "push", processed: false, created_at: Date.now(),
      payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main", pushed_at: at(pushed) / 1000 }, pusher: { name: "zed" }, sender: { login: "zed", id: 5 }, ...payload }),
    }));
    await t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
  };
  const commit = (id: string, message: string) => ({ id, message, timestamp: "2026-12-22T15:00:00Z", author: { name: "Zed" }, added: [], modified: ["a.ts"], removed: [] });
  /** Push n to main goes onto push n-1; its last commit is its head and names the task. */
  const main = ({ n, arrives, pushed, commits = 1 }: Push) => send(arrives, pushed, {
    ref: "refs/heads/main", before: head(n - 1), after: head(n),
    commits: Array.from({ length: commits }, (_, i) => (i === commits - 1 ? commit(head(n), `push ${n} (ct-77)`) : commit(`${n}${i}`.repeat(20), `part ${i} of push ${n}`))),
  });
  const all = (table: any) => t.run((ctx) => ctx.db.query(table).collect()) as Promise<any[]>;
  const landed = async () => (await all("tasks"))[0].landed;
  const stands = () => t.run(async (ctx) => changeStands(ctx, (await ctx.db.get(task))!));
  return { t, team, task, send, commit, main, all, landed, stands };
}

type Push = { n: number; arrives: string; pushed: string; commits?: number };
const second: Push = { n: 2, arrives: "16:00:10", pushed: "16:00:05", commits: 3 };
const third: Push = { n: 3, arrives: "16:00:10", pushed: "16:00:09" };
const oneSecond = [{ ...second, pushed: "16:00:09" }, third];
for (const [name, pushes] of Object.entries({
  "a push hours late": [third, { ...second, arrives: "18:00:00" }],
  "5 s apart, the first 9 s on its way and the next 11 s": [{ ...second, arrives: "16:00:14" }, { ...third, pushed: "16:00:10", arrives: "16:00:21" }],
  "one batch": [second, third],
  "one batch, the newer processed first": [third, second],
  "one second": oneSecond,
  "one second, the newer processed first": [...oneSecond].reverse(),
})) test(`main keeps the order its pushes were made in: ${name}`, async () => {
  const w = await world();
  await w.main({ n: 1, arrives: "16:00:01", pushed: "16:00:00" });
  for (const push of pushes) await w.main(push);
  const commits = (await w.all("commits")).sort((a, b) => a.main_at - b.main_at);
  expect(commits.map((c) => c.message)).toEqual(["push 1 (ct-77)", "part 0 of push 2", "part 1 of push 2", "push 2 (ct-77)", "push 3 (ct-77)"]);
  expect(new Set(commits.map((c) => c.main_at)).size).toBe(5);
  expect((await w.landed()).sha).toBe(head(3));
});

test("a push onto a commit placed by its arrival goes after it", async () => {
  const w = await world();
  await w.t.run((ctx) => ctx.db.insert("commits", { sha: head(1), message: "push 1", author_name: "Zed", author_email: "", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, team_id: w.team, main_at: at("16:00:30") }));
  await w.main({ n: 2, arrives: "16:00:31", pushed: "16:00:05" });
  expect((await w.all("commits")).map((c) => c.main_at)).toEqual([at("16:00:30"), at("16:00:30") + 1]);
});

// The task's change as its branch and as main have it: the same commit, or another sha after a rebase.
const OWN = "Say which side offers what\n\nTask: ct-77";
const branch = (w: Awaited<ReturnType<typeof world>>, arrives: string, pushed: string, sha = head(4), message = OWN) =>
  w.send(arrives, pushed, { ref: "refs/heads/codecast/ct-77", after: sha, commits: [w.commit(sha, message)] });
const land = (w: Awaited<ReturnType<typeof world>>, arrives: string, pushed: string, sha = head(5)) =>
  w.send(arrives, pushed, { ref: "refs/heads/main", before: head(0), after: sha, commits: [w.commit(sha, OWN)] });

test("a late landing is told when it was heard, and dated when it was pushed", async () => {
  const w = await world();
  await land(w, "18:00:00", "16:00:00");
  expect(await w.landed()).toMatchObject({ at: at("18:00:00"), landed_at: at("16:00:00") + 999, own_at: at("16:01:00") + 999 });
});

test("a push made after a landing that was heard late still waits to land", async () => {
  const w = await world();
  await branch(w, "15:00:02", "15:00:00");
  await branch(w, "17:00:02", "17:00:00", head(6), "Fix its second line\n\nTask: ct-77");
  await land(w, "18:00:00", "16:00:00");
  expect(await w.stands()).toBe("unlanded");
  await land(w, "18:30:02", "18:30:00", head(7));
  expect(await w.stands()).toBe("landed");
});

test("a branch and its landing that were both heard late, in either order, are landed", async () => {
  for (const landsFirst of [false, true]) {
    const w = await world();
    const steps = [() => branch(w, "18:00:00", "16:00:00"), () => land(w, "18:00:00", "16:00:01")];
    for (const step of landsFirst ? steps.reverse() : steps) await step();
    expect([landsFirst, await w.stands()]).toEqual([landsFirst, "landed"]);
  }
});

test("a branch push alone heard late does not reopen a change that landed after it", async () => {
  const w = await world();
  await land(w, "16:00:12", "16:00:10");
  await branch(w, "18:00:00", "16:00:00", head(4), `${OWN}, before its rebase`);
  expect(await w.stands()).toBe("landed");
});

test("a merge and a push are placed by GitHub's times, however each was heard", async () => {
  for (const [merged, mergeHeard, pushed, pushHeard] of [
    ["16:00:00", "16:00:08", "16:00:05", "16:00:09"],
    ["16:00:00", "18:00:00", "16:00:30", "18:00:01"],
    ["16:00:00", "18:00:00", "16:00:30", "16:00:32"],
  ]) {
    const w = await world();
    const merge = async () => {
      setSystemTime(at(mergeHeard));
      const event_id = await w.t.run(async (ctx: any) => {
        await ctx.db.insert("pull_requests", { team_id: w.team, github_pr_id: 9, repository: REPO, number: 4, title: "Say it", body: "", state: "open", author_github_username: "zed", head_ref: "codecast/ct-77", base_ref: "main", head_sha: head(4), linked_session_ids: [], task_ids: [w.task], created_at: 1, updated_at: 1 });
        return ctx.db.insert("github_webhook_events", { delivery_id: "m", event_type: "pull_request", processed: false, created_at: Date.now(), payload: JSON.stringify({ action: "closed", repository: { full_name: REPO, default_branch: "main" }, pull_request: { id: 9, merged: true, merge_commit_sha: head(8), merged_at: new Date(at(merged)).toISOString(), closed_at: new Date(at(merged)).toISOString() } }) });
      });
      await w.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id });
    };
    const steps: Array<[string, () => Promise<void>]> = [[mergeHeard, merge], [pushHeard, () => land(w, pushHeard, pushed)]];
    for (const [, step] of steps.sort((a, b) => a[0].localeCompare(b[0]))) await step();
    expect([mergeHeard, pushHeard, (await w.landed()).sha]).toEqual([mergeHeard, pushHeard, head(5)]);
  }
});

/** A world whose line deploys to `production`: pushes, deploys, and what each deploy says it holds. */
async function deploying() {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const [user] = await ctx.db.query("users").collect();
    const workspace = `team:${w.team}`;
    await ctx.db.insert("deploy_targets", { workspace, team_id: w.team, repository: REPO, name: "production", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["**"], publisher_user_id: user._id, published_at: 1, updated_at: 1 });
    const project = await ctx.db.insert("projects", { user_id: user._id, team_id: w.team, title: "P", status: "active", workspace, created_at: 1, updated_at: 1, line_profile: { finders: [], changed_at: 1, root: "/repo", device_id: "mac", deploy: { command: "./deploy.sh", target: "production", trigger: "person" } } });
    await ctx.db.patch(w.task, { project_id: project });
  });
  const deploy = (n: number, time: string) => {
    setSystemTime(at(time));
    return w.t.run((ctx: any) => recordDeployMarker(ctx, { workspace: `team:${w.team}`, team_id: w.team, target: "production", sha: head(n), repository: REPO, source: "acme", at: Date.now(), quiet: true } as any));
  };
  let ran = 0;
  /** Push 2 is the task's fix; a push's follow-up runs right after it. Says how many follow-ups ran. */
  const push = async (n: number, arrives: string, pushed: string) => {
    await w.send(arrives, pushed, { ref: "refs/heads/main", before: head(n - 1), after: head(n), commits: [w.commit(head(n), n === 2 ? "Fix (ct-77)" : `push ${n}`)] });
    const jobs = (await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => j.name.includes("takeLateCommits"));
    for (const job of jobs.slice(ran)) await w.t.mutation(internal.deploysBackfill.takeLateCommits, job.args[0] as any);
    const now = jobs.length - ran;
    ran = jobs.length;
    return now;
  };
  /** Each deploy's own commit, the commits it lists and the ones it carries fixes by. */
  const says = async () => (await w.all("deploys")).map((d) => [d.sha[0], (d.commits ?? []).map((c: any) => c.sha[0]).join(), d.carries.map((c: any) => c.merge_sha[0]).join()].join(" | "));
  await push(1, "16:00:01", "16:00:00");
  await deploy(1, "16:05:00");
  return { ...w, deploy, push, says };
}

test("a push heard after a newer one is live is on the deploy that took it out, and on no other", async () => {
  const w = await deploying();
  await w.push(3, "16:20:01", "16:20:00");
  await w.deploy(3, "16:25:00");
  expect(await w.push(2, "17:10:00", "16:10:00")).toBe(1);
  expect(await w.push(4, "17:20:01", "17:20:00")).toBe(0);
  await w.deploy(4, "17:25:00");
  expect(await w.says()).toEqual(["1 |  | ", "3 | 3,2 | 2", "4 | 4 | "]);
});

test("a deploy at the late push's own commit gets it, and the deploy after it only what came after", async () => {
  const w = await deploying();
  await w.deploy(2, "16:15:00");
  await w.push(3, "16:20:01", "16:20:00");
  await w.deploy(3, "16:25:00");
  expect(await w.push(2, "17:10:00", "16:10:00")).toBe(1);
  expect(await w.says()).toEqual(["1 |  | ", "2 | 2 | 2", "3 | 3 | "]);
});

test("a late push that is main's newest is on the deploy already made at it, and not on the next", async () => {
  const w = await deploying();
  await w.deploy(2, "16:15:00");
  expect(await w.push(2, "17:10:00", "16:10:00")).toBe(1);
  await w.push(3, "17:20:01", "17:20:00");
  await w.deploy(3, "17:25:00");
  expect(await w.says()).toEqual(["1 |  | ", "2 | 2 | 2", "3 | 3 | "]);
});

test("two late pushes, the deployed one heard first: each is on the deploy that took it out", async () => {
  const w = await deploying();
  await w.deploy(3, "16:25:00");
  await w.push(3, "17:10:00", "16:20:00");
  await w.push(2, "17:11:00", "16:10:00");
  expect(await w.says()).toEqual(["1 |  | ", "3 | 3,2 | 2"]);
  const other = await deploying();
  await other.deploy(3, "16:25:00");
  await other.push(2, "17:10:00", "16:10:00");
  await other.push(3, "17:11:00", "16:20:00");
  expect(await other.says()).toEqual(["1 |  | ", "3 | 3,2 | 2"]);
});

test("a pull request and its new head heard late do not hold a change that landed after them", async () => {
  const w = await world();
  const ISO = "2026-12-22T15:59:00Z";
  setSystemTime(at("18:00:00"));
  const event_id = await w.t.run((ctx) => ctx.db.insert("github_webhook_events", { delivery_id: "o", event_type: "pull_request", processed: false, created_at: Date.now(), payload: "{}" }));
  await w.t.mutation(internal.githubWebhooks.matchPRToConversation, { event_id, repository: REPO, pr_number: 5, head_ref: "codecast/ct-77", base_ref: "main", github_pr_id: 11, title: "Say it", body: "", author_username: "zed", head_sha: head(4), created_at: Date.parse(ISO), updated_at: Date.parse(ISO) });
  const [pr] = await w.all("pull_requests");
  await w.t.mutation(internal.githubWebhooks.applyPRSynchronize, { pr_id: pr._id, head_sha: head(6), happened_at: Date.parse(ISO) });
  await land(w, "18:00:00", "16:00:01");
  await w.t.run((ctx) => ctx.db.patch(pr._id, { state: "merged", merged_at: at("16:00:01") }));
  expect(await w.stands()).toBe("landed");
});

test("two pushes heard together, both the task's own: the later one is what landed", async () => {
  const w = await world();
  for (const [sha, before, pushed] of [[head(1), head(0), "16:00:00"], [head(2), head(1), "16:00:02"]]) {
    await w.send("16:00:03", pushed, { ref: "refs/heads/main", before, after: sha, commits: [w.commit(sha, OWN)] });
  }
  expect(await w.landed()).toMatchObject({ sha: head(2), own_at: at("16:00:03") });
});

test("a late tag's release is dated by its push, a prompt one by its arrival", async () => {
  const w = await world();
  const tag = (name: string, arrives: string, pushed: string) => w.send(arrives, pushed, { ref: `refs/tags/${name}`, after: head(9), commits: [] });
  await tag("v1.0.0", "18:00:00", "16:05:00");
  await tag("v1.0.1", "18:00:03", "18:00:01");
  expect((await w.all("external_events")).filter((e) => e.kind === "release").map((e) => [e.title, e.created_at])).toEqual([["v1.0.0", at("16:05:00")], ["v1.0.1", at("18:00:03")]]);
});

test("a push's time is GitHub's, and its arrival only when GitHub gives none", () => {
  const time = (pushed_at: unknown) => pushTime({ repository: { pushed_at } }, at("17:00:00"));
  expect(time(at("16:59:59") / 1000)).toBe(at("16:59:59"));
  expect(time("2026-12-22T16:00:00Z")).toBe(at("16:00:00"));
  for (const unknown of [undefined, null, "soon"]) expect(time(unknown)).toBe(at("17:00:00"));
});
