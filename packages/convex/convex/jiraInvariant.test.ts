// The promises of the Jira sync (issue-sync.md S14), held over random steps on a small fake Jira that keeps its own time and applies the writes it is sent: its steps, its checks (a) to (x) and the seeds are described in jiraInvariant.testkit.ts.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { byUser, recordTaskChange } from "./lib/taskHistory";
import { patchTask } from "./lib/taskWrite";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { insertTaskComment } from "./tasks";
import { schedulePushComment } from "./lib/issueRestricted";
import { LEVEL, deliver, everywhere } from "./jiraLift.testkit";
import { MOVES, STATUS, TASK_STATUS, converged, created, digestOnRow, madeReadFails, rng, startsIn, type Jira } from "./jiraInvariant.testkit";
const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });
const NOTE = /nn\d+n\d+x/;
const counts: Record<string, number> = {};
const count = (k: string, by = 1) => { counts[k] = (counts[k] ?? 0) + by; };

// What makes a seed replay: no job waits on the real clock. A job set for later than 250 ms (a retry, a continuation, a lease's expiry) never starts by itself, the walk runs it by hand.
async function run(seed: number, steps: number) {
  const trail: string[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((cb: any, ms?: number, ...rest: any[]) => (ms !== undefined && ms > 250 && String(new Error().stack).includes("convex-test") ? (0 as any) : real(cb, ms, ...rest))) as typeof setTimeout;
  try { await runSeed(seed, steps, trail); } catch (e) { console.log(`jira invariant RED: seed ${seed}, steps so far: ${trail.join(", ")}`); throw e; } finally { globalThis.setTimeout = real; }
}
async function runSeed(seed: number, steps: number, trail: string[]) {
  const madeHere = created.has(seed);
  const r = rng(seed);
  let clock = Date.parse("2026-12-10T12:00:00Z");
  const jiraTokens = new Set<string>();
  const personTokens = new Set<string>();
  const personRemoved = new Set<string>();
  // (s) the texts of a person's that stand on the task, by field, and the fields a person typed in since the last check.
  const owed = new Map<string, string>();
  const typed = new Set<string>();
  // The assignee a person set that Jira has not been sent, and whether a level came before it went: it is then never sent unless a person sets it again.
  let assigneePending = false;
  let assigneeDropped = false;
  let assigneeKept = false;
  let prevAssignee: string | undefined;
  // The texts of a person's that no write may carry (written while the task was restricted, or still waiting when the level came), and those that reached Jira.
  const dropped = new Set<string>();
  const inJira = new Set<string>();
  const violations: string[] = [];
  const known = new Set<string>();
  let n = 0;
  let modelRestricted = false;
  const jtoken = (kind: string) => { const t = `j${kind}${seed}n${n++}x`; jiraTokens.add(t); return t; };
  const ptoken = (kind: string) => { const t = `p${kind}${seed}n${n++}x`; personTokens.add(t); if (modelRestricted) dropped.add(t); return t; };
  const j: Jira = madeHere ? { summary: ptoken("t"), description: "", labels: [], restricted: false, updated: clock, status: startsIn[seed] ?? "todo", assignee: "" } : { summary: jtoken("t"), description: jtoken("d"), labels: [jtoken("l")], restricted: false, updated: clock, status: "todo", assignee: "" };
  let fail = false;
  // The request of the running operation (a push or a pull) that Jira answers with a rate limit or a refusal: its place among them, and the count so far.
  let refuseNth = 0;
  let refuseWith = 429;
  let reqs = 0;
  let refused = false;
  // What a pull got through, as the fake saw it: the search answered, and the comments page when the issue has more than it carries.
  let searchServed = false;
  let commentsServed = false;
  let embedComment = false;
  const posted: string[] = [];
  const noteTokens = new Set<string>();
  const commentTokens = new Map<string, boolean>();
  const askedComments = new Map<string, { refused: boolean; allowed: boolean; gone: boolean }>();
  // The task is filed in another workspace (a raw move of the task, as the tests of S5 make it), and the deleted issue is read again after.
  let away = false;
  let wasGone = false;
  // The fake says 404 to the issue while a deletion is delivered.
  let deleted = false;
  // A push (the one a local edit schedules too) that read the issue while it was restricted and the task not yet: it took the task out at once, with the time Jira gives the issue's last change.
  let sawLevel = false;
  // The status the issue was made in is still the one Jira holds: nobody moved it, here or there.
  let startKept = true;
  let failMadeRead = madeReadFails.has(seed);
  const puts: any[] = [];
  let moves = 0;
  // What Jira held after each write of the push that is running: a read fetched between two of its writes shows one of these.
  let mid: Jira[] = [];
  const raw = (s: Jira = j, withComment = false) => issue({}, { summary: s.summary, description: adf(s.description), labels: s.labels, status: STATUS[s.status], assignee: s.assignee === "bob" ? { accountId: "acc-bob", displayName: "Bob", emailAddress: "bob@acme.dev" } : s.assignee === "zed" ? { accountId: "zed", displayName: "Zed" } : null, ...(s.restricted ? { security: LEVEL } : {}), ...(withComment ? { comment: { total: 1, comments: [] } } : {}), updated: jt(s.updated) });
  // (w) a write that reaches Jira: the task must not be restricted, and what it carries was not written under a level.
  const written = (kind: string, body: unknown) => {
    const text = JSON.stringify(body ?? {});
    if (modelRestricted || j.restricted) violations.push(`a ${kind} reached Jira while the task is restricted: ${text.slice(0, 120)}`);
    if (away) violations.push(`a ${kind} reached Jira while the task is filed elsewhere: ${text.slice(0, 120)}`);
    for (const t of text.match(/p[tdlc]\d+n\d+x/g) ?? []) { if (dropped.has(t)) violations.push(`a ${kind} carried ${t}, written under a level or waiting when it came`); inJira.add(t); }
    count("w: writes checked");
  };
  const handler = alive((c) => {
    if (c.path.endsWith("/search/jql")) {
      if (String(c.body?.jql).includes("project !=")) return { body: { issues: [], isLast: true } };
      searchServed = true;
      return { body: { issues: [raw(j, embedComment)], isLast: true } };
    }
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001/comment") {
      commentsServed = true;
      return { body: { total: 1, comments: [{ id: `pc${n++}`, author: { displayName: "Bob" }, body: adf(jtoken("c")), created: jt(clock) }] } };
    }
    if (c.method === "POST" && c.path === "/rest/api/3/issue/10001/comment") {
      written("comment", c.body);
      posted.push(JSON.stringify(c.body));
      return { status: 201, body: { id: `cm${n++}` } };
    }
    if (deleted && c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { status: 404, body: { errorMessages: ["gone"] } };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001" && failMadeRead) { failMadeRead = false; return { status: 500, body: {} }; }
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") {
      // Only a push's read asks for the level; the look at the project that posting a comment takes (a retry of it may run in any later step) takes nothing out.
      if (j.restricted && String(c.query.get("fields") ?? "").includes("security")) sawLevel = true;
      return { body: raw() };
    }
    if (c.method === "GET" && c.path === "/rest/api/3/project/10000") return { body: { id: "10000", key: "ENG", issueTypes: [{ id: "10002", name: "Task", subtask: false, hierarchyLevel: 0 }] } };
    if (c.method === "GET" && c.path.endsWith("/transitions")) return { body: { transitions: [...(startsIn[seed] === "back" ? [transition("10", "Backlog", "Backlog", "new")] : []), transition("11", "Back", "To Do", "new"), transition("31", "Start", "In Progress", "indeterminate"), transition("41", "Finish", "Done", "done")] } };
    if (c.method === "GET" && c.path === "/rest/api/3/user/assignable/search") return { body: [{ accountId: "acc-bob", emailAddress: "bob@acme.dev" }] };
    if (fail && c.method !== "GET") return { status: 429, body: {} };
    if (c.method === "PUT" && c.path === "/rest/api/3/issue/10001/assignee") {
      written("assignee", c.body);
      if (c.body.accountId && assigneeDropped) violations.push("an assignee written under a level, or waiting when it came, was sent");
      assigneePending = false;
      j.assignee = c.body.accountId ? "bob" : "";
      j.updated = clock + 100;
      mid.push({ ...j, labels: [...j.labels] });
      return { status: 204 };
    }
    if (c.method === "POST" && c.path === "/rest/api/3/issue") { written("create", c.body); j.updated = clock; return { status: 201, body: { id: "10001", key: "ENG-7" } }; }
    if (c.method === "POST" && c.path.endsWith("/transitions")) {
      written("transition", c.body);
      j.status = MOVES[c.body.transition.id];
      startKept = false;
      j.updated = clock + 100;
      moves++;
      mid.push({ ...j, labels: [...j.labels] });
      return { status: 204 };
    }
    if (c.method === "PUT" && c.path === "/rest/api/3/issue/10001") {
      written("write", c.body);
      puts.push(c.body);
      const f = c.body.fields ?? {};
      if (f.summary !== undefined) j.summary = f.summary;
      if (f.description !== undefined) j.description = f.description === null ? "" : (f.description.content?.[0]?.content?.[0]?.text ?? "");
      for (const op of c.body.update?.labels ?? []) op.add ? (j.labels.includes(op.add) || j.labels.push(op.add)) : (j.labels = j.labels.filter((l) => l !== op.remove));
      j.updated = clock + 100;
      if (editNext && (f.summary !== undefined || f.description !== undefined)) { editNext = false; editedAfter = true; if (r.chance(0.5)) j.summary = jtoken("t"); else j.description = jtoken("d"); j.updated += 1; snapshots.push({ ...j, labels: [...j.labels] }); count("jira edits right after our write"); }
      mid.push({ ...j, labels: [...j.labels] });
      return { status: 204 };
    }
    return undefined;
  });
  const fake = fakeJira((c) => {
    reqs++;
    if (refuseNth > 0 && reqs === refuseNth) {
      refused = true;
      return c.method === "GET" || refuseWith === 429 ? { status: 429, body: {}, headers: { "Retry-After": "30" } } : { status: refuseWith, body: { errorMessages: ["refused"] } };
    }
    return handler(c);
  });
  const inner = fake.fetch;
  // A write that lands and is not answered (a 502, a dropped connection): the next PUT of a title or a description is the one.
  let unanswer: 0 | 502 | 504 | -1 = 0;
  let lost = false;
  // Someone edits the issue in Jira right after our next write of a title or a description lands, before any request of ours.
  let editNext = false;
  let editedAfter = false;
  // The answer to a write takes a moment, and Jira stamped it when it arrived.
  // The next read of the issue by a push lets a moment pass first (a lease that runs out meanwhile), and the next post of a comment lands with its answer lost.
  let outlive: (() => Promise<void>) | undefined;
  let lostPost = false;
  globalThis.fetch = (async (input: any, init: any) => {
    if (outlive && (init?.method ?? "GET") === "GET" && String(input).includes("/issue/10001") && !String(input).includes("/comment")) { const go = outlive; outlive = undefined; await go(); }
    if (lostPost && init?.method === "POST" && String(input).endsWith("/comment")) { lostPost = false; await inner(input, init); return new Response("{}", { status: 504 }); }
    const res = await inner(input, init);
    if (unanswer !== 0 && res.ok && init?.method === "PUT" && /"(summary|description|labels)"/.test(String(init.body))) {
      const how = unanswer;
      unanswer = 0;
      lost = true;
      clock += 200;
      setSystemTime(clock);
      if (how === -1) throw new TypeError("fetch failed");
      return new Response(how === 504 ? "Gateway timeout" : "Bad gateway", { status: how });
    }
    if (init?.method === "PUT" || (init?.method === "POST" && String(input).endsWith("/transitions"))) { clock += 200; setSystemTime(clock); } return res; }) as typeof fetch;
  const w = await world();
  const a = await w.mk("alpha");
  const bob = await w.person(a, "Bob", "bob@acme.dev");
  setSystemTime(clock);
  const lastLocal: Record<string, string> = {};
  if (madeHere) {
    // A task made here, open, and pushed as a new issue: Jira holds its title, and the link is all the sync has of it until the first read.
    const local = await w.local(a, { title: j.summary, status: "open" });
    await w.t.action(internal.issueSync.pushNewTask, { task_id: local });
    lastLocal.title = j.summary;
    count("runs from a task made here");
  } else await w.apply(a.source, raw());
  const [{ _id: id }] = await w.tasks();
  if (startsIn[seed]) {
    // The first read of an issue made from a task that nobody moved: it starts in the workflow's first status (a backlog, or one counted as in progress), which is no move of anyone's. The read right after the create may have failed too, and the first read then records it.
    clock += 1000;
    setSystemTime(clock);
    await w.apply(a.source, raw());
    const first = await w.task(id);
    if (first.status !== "open") throw new Error(`seed ${seed}: the open task became ${first.status} at the first read of its issue (${startsIn[seed]})`);
    count("f: first reads of a start in another status checked");
  }
  const snapshots: Jira[] = [{ ...j, labels: [...j.labels] }];
  // The titles and descriptions of Jira's that the task held at the end of a step: a person who undoes an edit puts back one of these. A text the task never held (Jira had it while the issue was restricted, or between two reads) is one nobody here could have typed back from the task.
  const taken = new Set<string>();
  const row = () => w.task(id);
  const asUser = w.t.withIdentity({ subject: `${a.user}|s` });
  const importJobs = async () => (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name.includes("importSource") && f.state.kind === "pending");
  // The pushes of a task (a retry, or one a step held back) that wait to be run by hand.
  const runPushJobs = async (after: number) => {
    const all = await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect());
    for (const job of all.filter((f: any) => /issueSync:push(Task|Comment)$/.test(f.name) && f.state.kind === "pending")) {
      await w.t.run(async (ctx: any) => { await ctx.scheduler.cancel(job._id); });
      clock = Math.max(clock, after, job.scheduledTime); setSystemTime(clock);
      await w.t.action(job.name.endsWith("pushTask") ? internal.issueSync.pushTask : internal.issueSync.pushComment, job.args[0]);
      count("pushes run by hand");
    }
  };
  for (const t of [j.summary, j.description, ...j.labels]) known.add(t);
  // Nobody here has edited the status: it follows Jira's.
  let statusOurs = false;
  // As the task mutations write it: the history row, then the patch that schedules the push.
  const edit = (field: string, value: unknown, schedule = true) => w.t.run(async (ctx: any) => {
    typed.add(field);
    const before = await ctx.db.get(id);
    await recordTaskChange(ctx, id, byUser(a.user), [[field, before[field], value]] as any);
    if (schedule) await patchTask(ctx, before, { [field]: value });
    else await ctx.db.patch(id, { [field]: value });
  });
  // The mutation the web calls, which a person's edit goes through: its history rows and its push are the real ones.
  const web = async (args: Record<string, unknown>) => {
    for (const field of Object.keys(args)) typed.add(field);
    await asUser.mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, ...args });
  };
  // Every job the step scheduled to run now has run, and the ones those scheduled (the sync log is written 25 ms after a save): the wait ends when a round leaves the pending jobs as the one before did. A job a step holds back (`holding`) or the guard of `run` keeps stays pending: the walk runs it.
  const drain = async () => {
    await new Promise((done) => setTimeout(done, 30));
    let before = "";
    for (let i = 0; i < 500; i++) {
      await w.t.finishInProgressScheduledFunctions();
      const now = (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.state.kind === "pending" || f.state.kind === "inProgress").map((f: any) => String(f._id)).sort().join();
      if (now === before) break;
      before = now;
      await new Promise((done) => setTimeout(done, 6));
    }
  };
  // What the sync must hold to be true after the reads it has been given: restricted once a restricted read newer than the last lift has landed, and lifted by an unrestricted read newer than that restricted one. A read older than the one that decided stays out.
  let modelAt = 0;
  let modelLifted = 0;
  // The newest read that showed the issue without a level: a level read older than it is old news, as one older than the lift is.
  let modelClear = 0;
  // The newest read that reached the task: an older one fetched later is no news (a read of Jira's older than what the task holds puts nothing back).
  let newest = j.updated;
  // What a level takes: every text of a person's that never reached Jira is dropped with it, and no write may carry it afterwards.
  const restrict = () => { if (!modelRestricted) { for (const t of personTokens) if (!inJira.has(t)) dropped.add(t); if (assigneePending) { assigneeDropped = true; assigneeKept = true; } } modelRestricted = true; };
  // The read that lifted the level, for the check that follows the step: the task must equal what it showed.
  let liftedBy: Jira | null = null;
  // A deletion marks the task gone at our own clock: a read of Jira's from before that time is stale to the task.
  let goneStamp = 0;
  const model = (snap: Jira) => {
    if (!snap.restricted && snap.updated <= goneStamp) return;
    if (snap.restricted && snap.updated > modelLifted && snap.updated >= modelClear) { restrict(); modelAt = Math.max(modelAt, snap.updated); }
    else if (!snap.restricted && modelRestricted && snap.updated > modelAt) { modelRestricted = false; modelLifted = snap.updated; modelClear = Math.max(modelClear, snap.updated); liftedBy = { ...snap, labels: [...snap.labels] }; }
    else if (!snap.restricted && !modelRestricted) modelClear = Math.max(modelClear, snap.updated);
  };
  const read = async (snap: Jira, comments: any[] = [], extra: Record<string, unknown> = {}) => {
    const out: any = await w.apply(a.source, raw(snap), comments, undefined, extra);
    model(snap);
    if (!out?.skipped) for (const t of [snap.summary, snap.description, ...snap.labels]) known.add(t);
    if (!out?.skipped && !snap.restricted) newest = Math.max(newest, snap.updated);
    return out;
  };
  // A delivery of a comment with its issue: a comment-only read of a task that is not restricted takes the comment and nothing of the issue, so it is no newer read of it (Jira's own deliveries are never comment-only: this is the engine's rule for the providers whose are).
  const deliverComment = async (snap: Jira, c: any) => {
    const [clockBefore, restrictedBefore, clearBefore] = [newest, modelRestricted, modelClear];
    const out = await read(snap, [c], { comment_only: true });
    if (!restrictedBefore) { newest = clockBefore; if (!snap.restricted) modelClear = clearBefore; } // ... and no news that the issue was clear either
    count("comment deliveries");
    if (out?.skipped) count(`comment deliveries skipped (${out.skipped})`);
  };
  // A pull, by the reconcile or by a sync pressed, against the fake: whether the issue reached the task (the search answered, and the comments page when the issue has one).
  const runPull = async (go: () => Promise<unknown>, nth: number) => {
    reqs = 0; refused = false; searchServed = false; commentsServed = false; refuseNth = nth; refuseWith = 429;
    await go();
    refuseNth = 0;
    if (refused) count("pulls that met a limit");
    if (!searchServed || (embedComment && !commentsServed)) return false;
    model(j);
    if (!j.restricted) { newest = Math.max(newest, j.updated); for (const t of [j.summary, j.description, ...j.labels]) known.add(t); }
    count("pulls that read the issue");
    return true;
  };
  // What a limit scheduled: the continuation of a stopped import. It runs after a long wait (or never, as when its run died), and now and then with the source paused first, which must stop it before any request.
  const continuations = async () => {
    for (let round = 0; round < 3; round++) {
      const jobs = await importJobs();
      if (jobs.length === 0) break;
      for (const job of jobs) {
        await w.t.run(async (ctx: any) => { await ctx.scheduler.cancel(job._id); });
        if (r.chance(0.3)) { count("continuations that never ran"); continue; }
        clock = Math.max(clock, job.scheduledTime) + r.below(25 * 60_000);
        setSystemTime(clock);
        const pause = r.chance(0.35);
        if (pause) await asUser.mutation("issueSync:updateSource" as any, { id: a.source, status: "paused" });
        let out: any;
        await runPull(async () => { out = await w.t.action(internal.issueSync.importSource, job.args[0]); }, !pause && r.chance(0.3) ? 1 + r.below(2) : 0);
        if (pause) {
          if (out?.applied !== 0 || reqs !== 0) throw new Error(`seed ${seed}: the continuation of a paused source read (${JSON.stringify(out)}, ${reqs} requests)`);
          await asUser.mutation("issueSync:updateSource" as any, { id: a.source, status: "active" });
          count("continuations of a paused source that stopped");
        } else count("continuations that ran");
      }
    }
    // The retries of pushes that met a limit wait as long as Jira said, or never run (as when the run that scheduled them died).
    if (r.chance(0.7)) await runPushJobs(clock);
  };
  const tokensIn = (text: string) => text.match(/[jp][tdlc]\d+n\d+x/g) ?? [];
  const check = async (step: number, op: string) => {
    const task = await row();
    for (const text of [task.title, task.description, ...(task.labels ?? [])]) if (jiraTokens.has(text)) taken.add(text);
    // The tables a task's content reaches. The records Convex keeps of a scheduled job's arguments are not here: they are the system's own and expire by themselves (issue-sync.md S14, "Not reached").
    const dump = await everywhere(w, id);
    const here = new Set(tokensIn(dump));
    // (a)
    if (!!task.external.restricted !== modelRestricted) throw new Error(`seed ${seed} step ${step} (${op}): the task is ${task.external.restricted ? "" : "not "}restricted and the reads given say it should ${modelRestricted ? "" : "not "}be`);
    if (modelRestricted) {
      count("a: checks while restricted");
      for (const t of jiraTokens) if (here.has(t)) {
        const tables = Object.entries(JSON.parse(dump)).filter(([, rows]) => JSON.stringify(rows).includes(t)).map(([name]) => name);
        throw new Error(`seed ${seed} step ${step} (${op}): Jira's text ${t} is in the database (${tables.join(", ")}) while the task is restricted: ...${dump.slice(Math.max(0, dump.indexOf(t) - 160), dump.indexOf(t) + 60)}`);
      }
    }
    // (b)
    for (const [field, t] of Object.entries(lastLocal)) {
      count("b: person's texts checked");
      if (!here.has(t)) throw new Error(`seed ${seed} step ${step} (${op}): the ${field} ${t} a person wrote is gone without a trace`);
    }
    for (const l of personTokens) {
      if (l.startsWith("pl") && !personRemoved.has(l) && (lastLocal[`label ${l}`] ?? "") === l) {
        count("b: person's labels checked");
        if (!here.has(l)) throw new Error(`seed ${seed} step ${step} (${op}): the label ${l} a person put on is gone without a trace`);
      }
    }
    expect(JSON.stringify(j)).not.toContain("restricted in Jira");
    // (c) a person's comment is on the task for good, and carries the mark when it could not go, whatever happened after (a lift never clears it).
    const rows = (await w.comments()).filter((x: any) => x.task_id === id);
    for (const [t, allowed] of commentTokens) {
      const c = rows.find((x: any) => x.text === t);
      if (!c) throw new Error(`seed ${seed} step ${step} (${op}): the comment ${t} a person wrote is gone`);
      if (!!c.external?.not_sent === allowed) throw new Error(`seed ${seed} step ${step} (${op}): the comment ${t} ${allowed ? "was sent on but carries the mark" : "could not go and carries no mark"}`);
      count("c: person's comments checked");
    }
    // (z) no digest rides on the task's own row, which every teammate reads.
    const onRow = await digestOnRow(w, id); if (onRow) throw new Error(`seed ${seed} step ${step} (${op}): the task row holds ${onRow}`);
    // (w)
    if (violations.length > 0) throw new Error(`seed ${seed} step ${step} (${op}): ${violations[0]}`);
    // (l) the lift is an ordinary first read: the task holds what Jira showed, and a text of a person's it replaced is in the history.
    const lifted: Jira | null = liftedBy;
    liftedBy = null;
    if (lifted && !task.external.restricted && !modelRestricted) {
      count("l: lifts checked");
      const same = (x: string[] | undefined, y: string[]) => [...(x ?? [])].sort().join(" ") === [...y].sort().join(" ");
      if (task.title !== lifted.summary) throw new Error(`seed ${seed} step ${step} (${op}): the title ${task.title} here after the read that lifted the level, which showed ${lifted.summary}`);
      if ((task.description ?? "") !== lifted.description) throw new Error(`seed ${seed} step ${step} (${op}): the description ${task.description} here after the read that lifted the level, which showed ${lifted.description}`);
      if (!same(task.labels, lifted.labels)) throw new Error(`seed ${seed} step ${step} (${op}): the labels ${JSON.stringify(task.labels)} here after the read that lifted the level, which showed ${JSON.stringify(lifted.labels)}`);
      const backlog = !!startsIn[seed] && startKept && lifted.status === startsIn[seed] && task.status === "open";
      if (task.status !== TASK_STATUS[lifted.status] && !backlog && !wasGone) throw new Error(`seed ${seed} step ${step} (${op}): the status ${task.status} here after the read that lifted the level, which showed ${lifted.status}`);
      const rows = ((await w.history()) as any[]).filter((h) => h.task_id === id && h.action === "text_replaced_by_sync");
      // The assignee is read as a first read: Jira's person with an account here, else nobody (the label says whom), and what a person set meanwhile is in the history.
      if (!wasGone) {
        count("l: assignees checked");
        if ((task.assignee || undefined) !== (lifted.assignee === "bob" ? String(bob) : undefined)) throw new Error(`seed ${seed} step ${step} (${op}): the assignee ${task.assignee} here after the read that lifted the level, which showed ${lifted.assignee}`);
        if (assigneeKept && prevAssignee && prevAssignee !== task.assignee) {
          if (!rows.some((h) => h.field === "assignee")) throw new Error(`seed ${seed} step ${step} (${op}): the assignee ${prevAssignee} a person set under the level was replaced by the read that lifted it and is not in the history`);
          count("l: replaced assignees kept");
        }
      }
      // What a lift leaves is Jira's: an assignee that is the same as the one a person set is sent as any other, and nothing waits any more.
      assigneeKept = assigneeDropped = assigneePending = false;
      const keptTexts = new Set(rows.flatMap((h) => [String(h.old_value ?? "")]));
      for (const [field, t] of Object.entries(lastLocal)) {
        if (field.startsWith("label ") || here.has(t) === false) continue;
        const now = field === "title" ? task.title : (task.description ?? "");
        if (now !== t && !inJira.has(t) && !keptTexts.has(t)) throw new Error(`seed ${seed} step ${step} (${op}): the ${field} ${t} a person wrote was replaced by the read that lifted the level and is not in the history`);
        if (now !== t && !inJira.has(t)) count("l: replaced texts kept");
      }
      for (const l of personTokens) {
        if (!l.startsWith("pl") || personRemoved.has(l) || inJira.has(l) || (lastLocal[`label ${l}`] ?? "") !== l) continue;
        if (!(task.labels ?? []).includes(l) && ![...keptTexts].some((v) => v.includes(l))) throw new Error(`seed ${seed} step ${step} (${op}): the label ${l} a person put on was replaced by the read that lifted the level and is not in the history`);
        if (!(task.labels ?? []).includes(l)) count("l: replaced labels kept");
      }
    }
    liftedBy = null;
    // (s) every text a person typed that stands on the task stays there until a person or an ordinary read replaces it, and a lift keeps what it replaces.
    const keptAll = ((await w.history()) as any[]).filter((h) => h.task_id === id && h.action === "text_replaced_by_sync").map((h) => String(h.old_value ?? ""));
    for (const [t, field] of [...owed]) {
      const now = field === "labels" ? ((task.labels ?? []) as string[]).includes(t) : (field === "title" ? task.title : (task.description ?? "")) === t;
      if (now) continue;
      const ordinary = !modelRestricted && !task.external.restricted && !lifted;
      if (!typed.has(field) && !ordinary && !(lifted && (inJira.has(t) || keptAll.some((v) => v.includes(t))))) throw new Error(`seed ${seed} step ${step} (${op}): the ${field} ${t} a person typed is not on the task any more, though nobody replaced it and the read that did was not an ordinary one`);
      owed.delete(t);
      count("s: texts replaced by a person, a read or a lift");
    }
    for (const field of ["title", "description"] as const) { const now = field === "title" ? task.title : (task.description ?? ""); if (personTokens.has(now)) owed.set(now, field); }
    for (const l of (task.labels ?? []) as string[]) if (personTokens.has(l)) owed.set(l, "labels");
    count("s: texts followed", owed.size);
    typed.clear();
    prevAssignee = task.assignee;
    // (i) one source, at most one import waiting to go on.
    count("i: chains counted");
    if ((await importJobs()).length > 1) throw new Error(`seed ${seed} step ${step} (${op}): the source has more than one import waiting`);
  };
  for (let step = 1; step <= steps; step++) {
    clock += 1000 + r.below(5000);
    setSystemTime(clock);
    const pick = r.below(100);
    let op = "";
    if (pick < 12) {
      op = "local edit";
      const task = await row();
      const which = r.below(7);
      if (which === 6) {
        // The assignee: a person with an account here, or nobody. It goes out as a push, and under a level it never does.
        const to = task.assignee ? "" : String(bob);
        await web({ assignee: to }); assigneePending = !!to; assigneeDropped = false; if (modelRestricted) assigneeKept = true; count(to ? "assignees set here" : "assignees cleared here");
      } else if (which >= 4) { const st = (["open", "in_progress", "done"] as const)[r.below(3)]; await web({ status: st }); statusOurs = true; count("status edits here"); }
      else if (which === 0 || which === 1) {
        const [field, key] = which === 0 ? (["title", "summary"] as const) : (["description", "description"] as const);
        // Now and then, while the task is not held, a person puts back a text Jira had earlier (an undo): it is Jira's whoever typed it last, and goes with a level.
        const earlier = [...taken].filter((x) => x.startsWith(which === 0 ? "jt" : "jd"));
        const back = earlier.length > 0 && !modelRestricted && r.chance(0.35) ? earlier[r.below(earlier.length)] : undefined;
        const t = back ?? ptoken(which === 0 ? "t" : "d");
        await web({ [field]: t });
        if (back) { delete lastLocal[field]; count(`${field}s put back to a text of Jira's`); } else lastLocal[field] = t;
      } else if (which === 2) {
        // Now and then a person puts back a label Jira brought that is off the task (an undo): it is Jira's whoever typed it.
        const earlier = [...taken].filter((x) => x.startsWith("jl") && !(task.labels ?? []).includes(x));
        const back = earlier.length > 0 && !modelRestricted && r.chance(0.35) ? earlier[r.below(earlier.length)] : undefined;
        const t = back ?? ptoken("l");
        await web({ labels: [...(task.labels ?? []), t] });
        if (back) count("labels put back to one of Jira's"); else lastLocal[`label ${t}`] = t;
      }
      else if (which === 3 && (task.labels ?? []).length > 0) {
        const gone = (task.labels as string[])[r.below(task.labels.length)];
        await web({ labels: (task.labels as string[]).filter((l) => l !== gone) });
        personRemoved.add(gone);
        delete lastLocal[`label ${gone}`];
      }
      count("local edits");
    } else if (pick < 26) {
      op = "jira edit";
      const which = r.below(5);
      if (which === 4) { j.assignee = (["", "zed", "bob"] as const).filter((x) => x !== j.assignee)[r.below(2)]; count("assignee moves in Jira"); }
      else if (which === 3) { const to = (["todo", "prog", "done"] as const).filter((x) => x !== j.status); j.status = to[r.below(to.length)]; startKept = false; count("status moves in Jira"); }
      else if (which === 0) j.summary = jtoken("t");
      else if (which === 1) j.description = jtoken("d");
      else if (r.chance(0.7) || j.labels.length === 0) j.labels = [...j.labels, jtoken("l")];
      else j.labels = j.labels.slice(1);
      j.updated = Math.max(clock, j.updated + 1);
      snapshots.push({ ...j, labels: [...j.labels] });
      count("jira edits");
    } else if (pick < 42) {
      op = "push";
      let bothField = "";
      let fields = ["title", "description", "labels", "status", "assignee"].filter(() => r.chance(0.7));
      if (fields.length === 0) fields.push("labels");
      if (r.chance(0.12)) {
        // The title or the description is changed in Jira, and before anyone here has read it, edited here too: the push cannot send ours.
        const field = r.chance(0.5) ? "title" : "description";
        if (field === "title") j.summary = jtoken("t"); else j.description = jtoken("d");
        j.updated = Math.max(clock, j.updated + 1);
        snapshots.push({ ...j, labels: [...j.labels] });
        clock += 1000;
        setSystemTime(clock);
        const t = ptoken(field === "title" ? "t" : "d");
        await edit(field, t, false);
        lastLocal[field] = t;
        fields = [field];
        bothField = field;
        count("both sides edited before a read");
      } else if (r.chance(0.2)) {
        // A person edits the title and the status together and both go out in one push: the title write lands first, the status move after.
        const t = ptoken("t");
        await edit("title", t, false);
        lastLocal.title = t;
        await edit("status", (["open", "in_progress", "done"] as const).filter((x) => x !== TASK_STATUS[j.status])[r.below(2)], false);
        statusOurs = true;
        fields = ["title", "status"];
        count("title and status edited together");
      }
      // A push of a field that a task filed elsewhere holds keeps it ours until it goes, as an edit does.
      if (away && fields.includes("status")) statusOurs = true;
      fail = bothField ? false : r.chance(0.2);
      if (fail) count("pushes refused with a 429");
      const before = { ...j, labels: [...j.labels] };
      mid = [];
      const [putsBefore, movesBefore] = [puts.length, moves];
      reqs = 0; refused = false; refuseWith = r.chance(0.3) ? 400 : 429;
      // A push that writes the title and then moves the status is refused most often at the status (the requests after the write), where it fails half way.
      const late = fields.includes("title") && fields.includes("status") && r.chance(0.5);
      refuseNth = !bothField && !fail && (late || r.chance(0.45)) ? (late ? 3 + r.below(2) : 1 + r.below(5)) : 0;
      const nth = refuseNth;
      // Now and then the write of the title or the description lands and its answer never comes.
      unanswer = !bothField && !fail && refuseNth === 0 && r.chance(0.35) ? ([502, 504, -1] as const)[r.below(3)] : 0;
      lost = false;
      editNext = !bothField && !fail && !j.restricted && r.chance(0.3); editedAfter = false;
      await w.t.action(internal.issueSync.pushTask, { task_id: id, fields });
      refuseNth = 0;
      unanswer = 0;
      editNext = false;
      await drain();
      if (lost) count("unanswered writes");
      count("pushes");
      if (refused) count(`pushes met a ${refuseWith === 429 ? "rate limit" : "refusal"} at request ${nth}`);
      // (h) a push that failed after its title went: the next title typed here is not taken for Jira's change, and goes out. It comes before any
      // read of the issue, which would record the title Jira holds and hide a push that stamped nothing (the reads of (e) are left out of such a push).
      if ((refused || lost) && !bothField && !editedAfter && puts.slice(putsBefore).some((p) => p.fields?.summary !== undefined) && fields.includes("title") && !modelRestricted && !j.restricted) {
        clock += 5000;
        setSystemTime(clock);
        const t = ptoken("t");
        await edit("title", t, false);
        lastLocal.title = t;
        await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["title"] });
        await drain();
        await read(j);
        await drain();
        const now = await row();
        if (!now.external.restricted) {
          count("h: titles typed after a half push checked");
          if (now.title !== t) throw new Error(`seed ${seed} step ${step}: the title ${t} typed after a push that failed half way is ${now.title} here after the next read`);
        }
        mid = [];
      }
      // (e) a read fetched between two writes of the push, landing after it, does not undo what the push wrote.
      const wrote = new Set<string>(puts.slice(putsBefore).flatMap((p) => [p.fields?.summary !== undefined ? "title" : "", p.fields?.description !== undefined ? "description" : ""]).concat(moves > movesBefore ? ["status"] : []).filter(Boolean));
      const held = await row();
      if (mid.length > 0 && wrote.size > 0 && !held.external.restricted && !modelRestricted && !editedAfter) {
        const had: Record<string, unknown> = { title: held.title, description: held.description ?? "", status: held.status };
        if (wrote.has("status") && wrote.size > 1) count("e: ... of a push that wrote the status after another field");
        // After each one, in the order they come: the next may put the value back and hide what the one before did.
        for (const snap of mid) {
          await read(snap);
          const now = await row();
          count("e: reads fetched during a push applied");
          if (!now.external.restricted) for (const f of wrote) {
            const value = f === "description" ? (now.description ?? "") : now[f];
            if (value !== had[f]) throw new Error(`seed ${seed} step ${step}: a read fetched while the push ran put the ${f} back to ${String(value)} after the push wrote ${String(had[f])}`);
          }
        }
      }
      // (g) a title or a description that Jira changed first and a push could not overwrite is Jira's after the next read of the issue.
      // (A task filed elsewhere keeps what waits to be sent, as on main: Jira's text comes in once it is back.)
      if (bothField && !modelRestricted && !j.restricted && !away) {
        const out: any = await read(j);
        await drain();
        const now = await row();
        // A field a gone task held while it could not send (away, then the issue deleted) is still ours: it goes with the next push of the task.
        if (!out?.skipped && !now.external.restricted && wasGone && (now.external.held_fields ?? []).includes(bothField)) count("g: fields still held checked");
        else if (!out?.skipped && !now.external.restricted) {
          count("g: fields Jira changed first checked");
          const want = bothField === "title" ? j.summary : j.description;
          const have = bothField === "title" ? now.title : (now.description ?? "");
          if (have !== want) throw new Error(`seed ${seed} step ${step}: the ${bothField} ${have} here after a read of ${want} that Jira changed first and a push could not overwrite`);
        }
      }
      // (c) a value of Jira's that no read of ours saw, and that no person here removed, is still there.
      count("c: pushes checked");
      for (const l of before.labels) if (!j.labels.includes(l) && !personRemoved.has(l)) throw new Error(`seed ${seed} step ${step}: a push took the label ${l} from Jira`);
      for (const f of ["summary", "description"] as const) if (!editedAfter && before[f] !== j[f] && jiraTokens.has(before[f]) && !known.has(before[f])) throw new Error(`seed ${seed} step ${step}: a push replaced the unread ${f} ${before[f]} in Jira`);
      fail = false;
    } else if (pick < 44) {
      op = "read";
      const mode = r.below(10);
      const snap = mode < 2 && snapshots.length > 1 ? snapshots[r.below(snapshots.length)] : j;
      const late = snap !== j;
      if (late) count("late reads");
      const ref = newest;
      const was = late && !modelRestricted && !snap.restricted ? await row() : undefined;
      const out = await read(snap);
      count("reads");
      // (k) a read older than the newest one the task holds brings nothing back (its comments still count).
      if (was && snap.updated < ref && !modelRestricted) {
        const now = await row();
        count("k: older reads checked");
        for (const f of ["title", "description", "status", "labels"] as const) if (JSON.stringify(now[f]) !== JSON.stringify(was[f])) throw new Error(`seed ${seed} step ${step}: a read older than the one the task holds put the ${f} back to ${JSON.stringify(now[f])} from ${JSON.stringify(was[f])}`);
      }
      if (out?.skipped) count(`reads skipped (${out.skipped})`);
      // (f) the status of a task nobody here edited is Jira's after a read of the issue as it stands.
      const now = await row();
      if (!late && !out?.skipped && !statusOurs && !j.restricted && !now.external.restricted && startsIn[seed] && startKept && j.status === startsIn[seed]) {
        // A task made here, open, whose issue starts in a backlog or an in-progress status: nobody moved either, so the first read leaves it open.
        count("f: reads of a start in another status checked");
        if (now.status !== "open") throw new Error(`seed ${seed} step ${step}: the open task became ${now.status} after a read of the status its issue started in`);
      } else if (!late && !out?.skipped && !statusOurs && !wasGone && !j.restricted && !now.external.restricted && !(now.external.held_fields ?? []).includes("status")) { // a status held while the task is filed elsewhere is ours (a retry run by hand held it)
        count("f: reads of the status checked");
        if (now.status !== TASK_STATUS[j.status]) throw new Error(`seed ${seed} step ${step}: the status ${now.status} here after a read of ${j.status} in Jira that nobody here edited`);
      }
      if (mode === 9) { await read(snap); count("doubled reads"); }
    } else if (pick < 47 && !j.restricted && !modelRestricted && !away && !wasGone) {
      // A project taken off and put back: what Jira said stays on record with the task, so a level that comes next takes it out as before, and what a person typed first stays.
      op = "source removed and added again";
      const { _id, _creationTime, ...src } = await w.t.run(async (ctx: any) => await ctx.db.get(a.source));
      await asUser.mutation(api.issueSync.removeSource, { id: a.source }); await drain();
      a.source = await w.t.run(async (ctx: any) => await ctx.db.insert("issue_sync_sources", src));
      await read(j); await drain(); count("sources removed and added again");
    } else if (pick < 51 && !j.restricted && !modelRestricted && !away && !wasGone) {
      // A push whose lease runs out and goes to another push before its write: it sends nothing, and what it was to send goes out with the next push. A text of a person's typed meanwhile stays.
      op = "push that outlives its lease";
      const [t1, t2] = [ptoken("t"), ptoken("t")];
      await edit("title", t1, false); lastLocal.title = t1;
      outlive = async () => { clock += 6 * 60_000; setSystemTime(clock); await edit("title", t2, false); lastLocal.title = t2; const slot: any = await w.t.mutation(internal.issuePush.begin, { task_id: id, fields: ["title"] }); await w.t.mutation(internal.issuePush.end, { task_id: id, lease: slot.lease }); };
      const putsBefore = puts.length;
      await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["title"] });
      const onRow = await digestOnRow(w, id); if (onRow) throw new Error(`seed ${seed} step ${step}: the push that lost its lease left ${onRow} on the task row`);
      if (!outlive) { count("pushes that lost their lease"); if (puts.slice(putsBefore).some((p) => p.fields?.summary === t1)) throw new Error(`seed ${seed} step ${step}: a push that lost its lease wrote its title`); }
      outlive = undefined; await drain();
    } else if (pick < 56 && !j.restricted && !modelRestricted && !away && !wasGone) {
      // A comment of ours reaches Jira and the answer is lost (a 504): the comment Jira then delivers is the same one, with no mark, never a second.
      op = "comment with a lost answer";
      const t = ptoken("c");
      lostPost = true;
      await w.t.run(async (ctx: any) => { await schedulePushComment(ctx, await ctx.db.get(id), await insertTaskComment(ctx, id, { author: "Ana", text: t, comment_type: "note" })); });
      await drain();
      const reached = !lostPost; lostPost = false;
      if (reached) {
        await deliverComment(j, { id: `c${n++}`, author: { displayName: "Bot" }, body: adf(t), created: jt(clock) });
        const found = (await w.comments()).filter((x: any) => x.task_id === id && x.text === t);
        if (found.length !== 1 || found[0].external?.not_sent) throw new Error(`seed ${seed} step ${step}: the comment ${t} whose answer was lost is ${found.length} comment(s) after Jira delivered it${found[0]?.external?.not_sent ? ", marked as not sent" : ""}`);
        commentTokens.set(t, true); count("comments whose answer was lost");
      }
    } else if (pick < 62) {
      // A delivery for a comment, at any time: the issue it carries is read as any read is, and the comment goes in with it.
      op = "comment delivery";
      await deliverComment(r.chance(0.2) && snapshots.length > 1 ? snapshots[r.below(snapshots.length)] : j, { id: `c${n}`, author: { displayName: "Bob" }, body: adf(jtoken("c")), created: jt(clock) });
    } else if (pick < 68) {
      // What starting a session on the task writes (tasks.spawnSessionForTask): a title cut from the task's, its short title made from that, the link both ways. The brief it queues is the session's own and out of what a restriction reaches (issue-sync.md S14).
      op = "session"; await w.t.run(async (ctx: any) => {
        const task = await ctx.db.get(id);
        const conversation = await ctx.db.insert("conversations", { user_id: a.user, team_id: a.team, session_id: `s${n++}`, agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0, is_private: false, team_visibility: "full", active_task_id: id, title: task.title.slice(0, 80), ...(r.chance(0.5) ? { short_title: `S ${task.title.slice(0, 30)}` } : {}), ...(r.chance(0.3) ? { earlier_titles: [task.title.slice(0, 80)] } : {}) });
        await ctx.db.patch(id, { conversation_ids: [...(task.conversation_ids ?? []), conversation], first_linked_conversation: task.first_linked_conversation ?? conversation });
      });
      count("sessions started");
    } else if (pick < 76) {
      if (r.chance(0.5)) {
        // A note codecast writes for itself (an unblock, a hand-off): on the task, restricted or not, and nothing ever asks to push it.
        op = "note";
        const t = `nn${seed}n${n++}x`;
        noteTokens.add(t);
        await w.t.run(async (ctx: any) => { await insertTaskComment(ctx, id, { author: "codecast", text: `Unblocked: ${t} is done`, comment_type: "note" }); });
        count("notes written");
        if (modelRestricted) count("notes written while restricted");
      } else {
        // A comment a person writes here: its push is asked for in the transaction that wrote it, and only when the task is not restricted then.
        op = "comment here";
        const t = ptoken("c");
        reqs = 0; refused = false; refuseWith = 429;
        refuseNth = r.chance(0.2) ? 1 + r.below(2) : 0;
        // What the mutations that write a comment do (tasks.ts): the row, then `schedulePushComment` (lib/issueRestricted.ts), which decides from the task as it stands.
        const allowed: boolean = await w.t.run(async (ctx: any) => {
          const cid = await insertTaskComment(ctx, id, { author: "Ana", text: t, comment_type: "note" });
          await schedulePushComment(ctx, await ctx.db.get(id), cid);
          return !(await ctx.db.get(cid)).external?.not_sent;
        });
        if (allowed === (modelRestricted || away)) throw new Error(`seed ${seed} step ${step}: a comment is ${allowed ? "" : "not "}allowed to go while the task is ${modelRestricted ? "restricted" : away ? "filed elsewhere" : "free"}`);
        commentTokens.set(t, allowed);
        await drain();
        refuseNth = 0;
        // Its push looks at the issue first, as a push of fields does: a level the task had not read takes it out, and the comment carries the mark.
        const found = !!(await w.comments()).find((x: any) => x.text === t)?.external?.not_sent;
        if (allowed && found) count("comments that found a level");
        commentTokens.set(t, !found);
        askedComments.set(t, { refused, allowed: !found, gone: !!(await row()).external.gone });
        count(allowed ? "comments asked" : "comments asked while restricted");
      }
    } else if (pick >= 80 && pick < 84 && !j.restricted && !modelRestricted && !away) {
      // An edit whose push is scheduled and not yet run when a level comes and is lifted (it runs after the lift), now and then after a failed push and a read.
      op = "level between an edit and its push";
      const to = (await row()).assignee ? "" : String(bob);
      const field = (["title", "description", "labels", "assignee"] as const)[r.below(4)];
      const t = ptoken(field === "labels" ? "l" : field === "title" ? "t" : "d");
      await holding(async () => {
        if (field === "assignee") { await web({ assignee: to }); assigneePending = !!to; assigneeDropped = false; }
        else if (field === "labels") { await web({ labels: [...((await row()).labels ?? []), t] }); lastLocal[`label ${t}`] = t; }
        else { await web({ [field]: t }); lastLocal[field] = t; }
      });
      const settled = async () => { await new Promise((done) => setTimeout(done, 30)); await w.t.finishInProgressScheduledFunctions(); };
      if (r.chance(0.4)) { fail = true; await runPushJobs(clock); fail = false; await settled(); await read(j); count("reads between a failed push and a level"); }
      for (const level of [true, false]) {
        j.restricted = level; j.updated = Math.max(clock, j.updated + 1); snapshots.push({ ...j, labels: [...j.labels] }); count(level ? "levels set" : "levels lifted"); await read(j); await settled();
        const cur: any = await row(), e = cur.external; if (level && e.restricted && (field === "labels" ? cur.labels?.includes(t) : field === "assignee" ? String(cur.assignee ?? "") === to : cur[field] === t) && !(e.dropped?.fields ?? []).includes(field)) throw new Error(`seed ${seed} step ${step} (${op}): the ${field} edited here and still on the task, not yet confirmed by Jira, is not among the fields the level dropped`);
      }
      await runPushJobs(clock); count("levels between an edit and its push");
    } else if (pick < 84) {
      op = j.restricted ? "lift" : "restrict";
      j.restricted = !j.restricted;
      j.updated = Math.max(clock, j.updated + 1);
      snapshots.push({ ...j, labels: [...j.labels] });
      count(j.restricted ? "levels set" : "levels lifted");
      // The next read of the issue finds it so (a delivery, or the pull after), or a push does first.
      if (r.chance(0.6)) await read(j);
    } else if (pick < 92) {
      // A pull of the source, by a reconcile or by a sync pressed. Any request of it can meet a limit: the import then waits and goes on after.
      op = "pull";
      const reconcile = r.chance(0.5);
      embedComment = r.chance(0.5);
      await runPull(() => (reconcile ? w.t.action(internal.issueSync.reconcileSources, {}) : w.t.action(internal.issueSync.importSource, { source_id: a.source })), r.chance(0.5) ? 1 + r.below(embedComment ? 3 : 2) : 0);
      count(reconcile ? "reconciles" : "syncs pressed");
      await continuations();
    } else if (pick < 94 && !j.restricted && !modelRestricted && !away) {
      // A write of the title, the description or a label lands and its answer is lost. Then a level, an edit here, a lift and a second level: the words that reached Jira are ours and stay in the database.
      op = "lost answer, two levels";
      const field = (["title", "description", "labels"] as const)[r.below(3)];
      const t = ptoken(field === "labels" ? "l" : field === "title" ? "t" : "d");
      unanswer = ([502, 504, -1] as const)[r.below(3)];
      await web(field === "labels" ? { labels: [...((await row()).labels ?? []), t] } : { [field]: t });
      await drain();
      unanswer = 0;
      await read(j); await drain();
      if (field === "labels") lastLocal[`label ${t}`] = t; else lastLocal[field] = t;
      for (const [i, level] of [true, false, true].entries()) {
        clock += 1000; setSystemTime(clock);
        j.restricted = level; j.updated = Math.max(clock, j.updated + 1); snapshots.push({ ...j, labels: [...j.labels] });
        await read(j); await drain();
        if (i === 0) {
          // A new edit of the same field, under the level: it is dropped, and the words that reached Jira are not the task's any more.
          const t2 = ptoken(field === "labels" ? "l" : field === "title" ? "t" : "d");
          await web(field === "labels" ? { labels: [...((await row()).labels ?? []), t2] } : { [field]: t2 });
          if (field === "labels") lastLocal[`label ${t2}`] = t2; else lastLocal[field] = t2;
          await drain();
        }
      }
      if (inJira.has(t) && lost) { count("lost answers followed by two levels"); if (!(await everywhere(w, id)).includes(t)) throw new Error(`seed ${seed} step ${step} (${op}): the ${field} ${t} that reached Jira, its answer lost, is gone everywhere after a second level`); }
    } else if (pick < 96) {
      // The task is filed in another workspace and comes back: what is written meanwhile waits (a level found meanwhile drops it), and goes on return.
      op = away ? "back" : "away";
      if (!away) await w.patch(id, { workspace: `user:${a.user}` });
      else { await w.patch(id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [id] }); }
      away = !away;
      count(away ? "moves away" : "moves back");
    } else if (pick < 98) {
      // The issue is deleted in Jira (a delivery), and read again afterwards as any read is: a deletion moves nothing of the level's time.
      op = "deletion";
      deleted = true; await deliver(w, a, "jira:issue_deleted"); goneStamp = clock; deleted = false;
      // The issue is back (moved away and returned): Jira stamps a change, newer than the time the deletion was marked at.
      j.updated = Math.max(clock + 1, j.updated + 1);
      snapshots.push({ ...j, labels: [...j.labels] });
      wasGone = true;
      count("deletions");
    } else {
      op = "wait"; clock += 60_000; await continuations();
    }
    await drain();
    if (sawLevel && !modelRestricted && j.restricted && j.updated > modelLifted && j.updated >= modelClear) { restrict(); modelAt = Math.max(modelAt, j.updated); count("levels found by a push"); }
    sawLevel = false;
    trail.push(`${step} ${op}`);
    await check(step, op);
    count("steps");
    count(`step: ${op}`);
  }
  // The run ends with the level lifted and nothing refused: what is still to be sent is sent, and Jira's own moves are read. Then the task
  // and the issue hold the same title, description and labels, whatever was typed here and whatever Jira did on the way. A field that differs for good is a push that never took or a read that never converged.
  if (away) { await w.patch(id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [id] }); away = false; }
  clock += 5000;
  setSystemTime(clock);
  // Jira's own time of its last change stays: a level lifted is a change too, and the only one dated now.
  if (j.restricted) j.updated = Math.max(clock, j.updated + 1);
  j.restricted = false;
  for (let round = 0; round < 3; round++) {
    clock += 5000;
    setSystemTime(clock);
    await read(j);
    await drain();
    clock += 5000;
    setSystemTime(clock);
    await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["title", "description", "labels", "status", "assignee"] });
    await drain();
  }
  clock += 5000;
  setSystemTime(clock);
  await read(j);
  await drain();
  converged({ seed, end: await row(), j, posted, noteTokens, askedComments, startKept, wasGone, count });
}
// The short run: two seeds (an imported issue, a task made here) of 45 steps. JIRA_INVARIANT_SEEDS=5,6,7 runs those seeds instead, JIRA_INVARIANT_STEPS long (140 by default).
const only = process.env.JIRA_INVARIANT_SEEDS?.split(",").map(Number);

test("random steps keep the promises, over several runs", async () => {
  const seeds = only ?? [11, 29];
  const steps = Number(process.env.JIRA_INVARIANT_STEPS) || (only ? 140 : 45);
  for (const seed of seeds) await run(seed, steps);
  console.log(`jira invariant run: ${JSON.stringify(counts)}`);
  expect(counts["runs that converged"]).toBe(seeds.length);
  expect(counts["steps"]).toBe(seeds.length * steps);
  if (only) return;
  // What every short run reaches, with room to spare.
  expect(counts["a: checks while restricted"]).toBeGreaterThan(10);
  expect(counts["w: writes checked"]).toBeGreaterThan(10);
  for (const k of ["sources removed and added again", "pushes that lost their lease", "comments whose answer was lost"]) expect(counts[k], k).toBeGreaterThan(0);
}, only ? 3_600_000 : 60_000);
