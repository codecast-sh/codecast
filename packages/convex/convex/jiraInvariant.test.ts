// The promises of the Jira sync, held over a long run of random steps (issue-sync.md S14), on a small fake Jira that keeps its own time and applies
// the writes it is sent. The steps are local edits of the title, the description and the labels (written as the task mutations write them, history
// row and push included), edits in Jira, pushes (some refused with a 429), reads that are late or arrive twice, comment deliveries, comments a person
// writes, sessions started from the task, a security level set on the issue and lifted again. The run is fixed by its seed, so a failure names the
// step and can be replayed. Every text Jira gives is a marked string, new per edit. After every step:
//   (a) while the issue is restricted, no text that came from Jira is in ANY table of the database, so a copy made somewhere new is found,
//   (b) nothing a person wrote is gone without a trace (it is on the task, or in a row of its history),
//   (c) a push never takes from Jira a value no read of ours had seen and no person here removed,
//   (e) a read fetched while a push ran (between its writes) does not undo what the push wrote,
//   (f) a task whose status nobody here ever edited holds the status Jira holds after every read of the issue as it stands,
//   (w) no write reaches Jira while the task is restricted, and none carries a text a person wrote while it was, or that was waiting when the level came,
//   (l) after the read that lifts the level the task equals Jira in title, description, labels and status, and the text of a person's that read replaced is in the history.
// Some runs start from a task made here and pushed as a new issue (two of them in a workflow whose first status is a backlog), the others from an
// imported issue. The status moves on both sides too. Any request of a push or of a pull can meet a rate limit or a refusal, and the continuation of
// a stopped import runs after a long wait, with the source paused first now and then (g2 below); reads land out of order; notes codecast writes for
// itself are on the task while it is restricted and must never reach Jira, and neither must a comment a person writes then.
// Beside those: a task is moved to another workspace and back (what a person writes while it is away waits, as it does on main, and the level wins over
// what waits), the issue is deleted and read again, a write lands and its answer is a 502, a 504 or a dropped connection, a push is refused (429, 400), and a
// comment a person writes is decided where it is written (a comment under a level, or while the task is away, is marked "Not sent to Jira" and never goes):
//   (c) every word a person wrote, a comment too, is on the task, in its history, or on the comment, and the mark on a comment is never cleared.
// A red run prints its seed and its steps.
// At the end (d): with the level lifted and nothing refused, the task and the issue hold the same title, description, labels and status.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { byUser, recordTaskChange } from "./lib/taskHistory";
import { patchTask } from "./lib/taskWrite";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { insertTaskComment, schedulePushComment } from "./tasks";
import { LEVEL, deliver, everywhere } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

/** A small deterministic generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}

type Status = "todo" | "prog" | "done" | "back";
type Jira = { summary: string; description: string; labels: string[]; restricted: boolean; updated: number; status: Status };
const STATUS = {
  back: { id: "s-10", name: "Backlog", statusCategory: { key: "new" } },
  todo: { id: "s-11", name: "To Do", statusCategory: { key: "new" } },
  prog: { id: "s-31", name: "In Progress", statusCategory: { key: "indeterminate" } },
  done: { id: "s-41", name: "Done", statusCategory: { key: "done" } },
};
const TASK_STATUS: Record<Status, string> = { back: "backlog", todo: "open", prog: "in_progress", done: "done" };
const MOVES: Record<string, Status> = { "10": "back", "11": "todo", "31": "prog", "41": "done" };
const NOTE = /nn\d+n\d+x/;
const created = new Set([29, 83, 197]);
/** The status a project starts a new issue in, for a task made here: a backlog, or a status counted as in progress. Nobody moved it, so the task stays open. */
const startsIn: Record<number, Status> = { 29: "back", 197: "back", 83: "prog" };
/** The tasks whose issue was made but whose read right after the create failed. */
const madeReadFails = new Set([197]);
const counts: Record<string, number> = {};
const count = (k: string, by = 1) => { counts[k] = (counts[k] ?? 0) + by; };

async function run(seed: number, steps: number) {
  const trail: string[] = [];
  try { await runSeed(seed, steps, trail); } catch (e) { console.log(`jira invariant RED: seed ${seed}, steps so far: ${trail.join(", ")}`); throw e; }
}

async function runSeed(seed: number, steps: number, trail: string[]) {
  const madeHere = created.has(seed);
  const r = rng(seed);
  let clock = Date.parse("2026-12-10T12:00:00Z");
  const jiraTokens = new Set<string>();
  const personTokens = new Set<string>();
  const personRemoved = new Set<string>();
  // The texts of a person's that no write may carry (written while the task was restricted, or still waiting when the level came), and those that reached Jira.
  const dropped = new Set<string>();
  const inJira = new Set<string>();
  const violations: string[] = [];
  const known = new Set<string>();
  let n = 0;
  let modelRestricted = false;
  const jtoken = (kind: string) => { const t = `j${kind}${seed}n${n++}x`; jiraTokens.add(t); return t; };
  const ptoken = (kind: string) => { const t = `p${kind}${seed}n${n++}x`; personTokens.add(t); if (modelRestricted) dropped.add(t); return t; };
  const j: Jira = madeHere ? { summary: ptoken("t"), description: "", labels: [], restricted: false, updated: clock, status: startsIn[seed] ?? "todo" } : { summary: jtoken("t"), description: jtoken("d"), labels: [jtoken("l")], restricted: false, updated: clock, status: "todo" };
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
  // A push (the one a local edit schedules too) that read the issue while it was restricted and the task not yet: it took the task out at once,
  // with the time Jira gives the issue's last change.
  let sawLevel = false;
  // The status the issue was made in is still the one Jira holds: nobody moved it, here or there.
  let startKept = true;
  let failMadeRead = madeReadFails.has(seed);
  const puts: any[] = [];
  let moves = 0;
  // What Jira held after each write of the push that is running: a read fetched between two of its writes shows one of these.
  let mid: Jira[] = [];
  const raw = (s: Jira = j, withComment = false) => issue({}, { summary: s.summary, description: adf(s.description), labels: s.labels, status: STATUS[s.status], ...(s.restricted ? { security: LEVEL } : {}), ...(withComment ? { comment: { total: 1, comments: [] } } : {}), updated: jt(s.updated) });
  // (w) a write that reaches Jira: the task must not be restricted, and what it carries was not written under a level.
  const written = (kind: string, body: unknown) => {
    const text = JSON.stringify(body ?? {});
    if (modelRestricted) violations.push(`a ${kind} reached Jira while the task is restricted: ${text.slice(0, 120)}`);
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
    if (fail && c.method !== "GET") return { status: 429, body: {} };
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
  // The answer to a write takes a moment, and Jira stamped it when it arrived.
  globalThis.fetch = (async (input: any, init: any) => {
    const res = await inner(input, init);
    if (unanswer !== 0 && res.ok && init?.method === "PUT" && /"(summary|description)"/.test(String(init.body))) {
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
    // The first read of an issue made from a task that nobody moved: it starts in the workflow's first status (a backlog, or one counted as in
    // progress), which is no move of anyone's. The read right after the create may have failed too, and the first read then records it.
    clock += 1000;
    setSystemTime(clock);
    await w.apply(a.source, raw());
    const first = await w.task(id);
    if (first.status !== "open") throw new Error(`seed ${seed}: the open task became ${first.status} at the first read of its issue (${startsIn[seed]})`);
    count("f: first reads of a start in another status checked");
  }
  const snapshots: Jira[] = [{ ...j, labels: [...j.labels] }];
  // The titles and descriptions of Jira's that the task held at the end of a step: a person who undoes an edit puts back one of these. A text the
  // task never held (Jira had it while the issue was restricted, or between two reads) is one nobody here could have typed back from the task.
  const taken = new Set<string>();
  const row = () => w.task(id);
  const asUser = w.t.withIdentity({ subject: `${a.user}|s` });
  const importJobs = async () => (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name.includes("importSource") && f.state.kind === "pending");
  for (const t of [j.summary, j.description, ...j.labels]) known.add(t);
  // Nobody here has edited the status: it follows Jira's.
  let statusOurs = false;
  // As the task mutations write it: the history row, then the patch that schedules the push.
  const edit = (field: string, value: unknown, schedule = true) => w.t.run(async (ctx: any) => {
    const before = await ctx.db.get(id);
    await recordTaskChange(ctx, id, byUser(a.user), [[field, before[field], value]] as any);
    if (schedule) await patchTask(ctx, before, { [field]: value });
    else await ctx.db.patch(id, { [field]: value });
  });
  // Every job the step scheduled has run, and the ones those scheduled: the sync log is written 25 ms after a save, so that is waited for too.
  // (A job due much later, a push lease's expiry, is not waited for.)
  const drain = async () => {
    for (let i = 0; i < 10; i++) {
      await new Promise((done) => setTimeout(done, i === 0 ? 30 : 6));
      await w.t.finishInProgressScheduledFunctions();
      const due = await w.t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => (f.state.kind === "pending" || f.state.kind === "inProgress") && f.scheduledTime <= Date.now() + 100).length);
      if (due === 0) break;
    }
  };
  // What the sync must hold to be true after the reads it has been given: restricted once a restricted read newer than the last lift has
  // landed, and lifted by an unrestricted read newer than that restricted one. A read older than the one that decided stays out.
  let modelAt = 0;
  let modelLifted = 0;
  // The newest read that showed the issue without a level: a level read older than it is old news, as one older than the lift is.
  let modelClear = 0;
  // The newest read that reached the task: an older one fetched later is no news (a read of Jira's older than what the task holds puts nothing back).
  let newest = j.updated;
  // What a level takes: every text of a person's that never reached Jira is dropped with it, and no write may carry it afterwards.
  const restrict = () => { if (!modelRestricted) for (const t of personTokens) if (!inJira.has(t)) dropped.add(t); modelRestricted = true; };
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
  // What a limit scheduled: the continuation of a stopped import. It runs after a long wait (or never, as when its run died), and now and then
  // with the source paused first, which must stop it before any request.
  const continuations = async () => {
    for (let round = 0; round < 3; round++) {
      const jobs = await importJobs();
      if (jobs.length === 0) return;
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
  };
  const tokensIn = (text: string) => text.match(/[jp][tdlc]\d+n\d+x/g) ?? [];

  const check = async (step: number, op: string) => {
    const task = await row();
    for (const text of [task.title, task.description]) if (jiraTokens.has(text)) taken.add(text);
    // The tables a task's content reaches. The records Convex keeps of a scheduled job's arguments are not here: they are the system's own
    // and expire by themselves (issue-sync.md S14, "Not reached").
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
      const which = r.below(6);
      if (which >= 4) { const st = (["open", "in_progress", "done"] as const)[r.below(3)]; await edit("status", st); statusOurs = true; count("status edits here"); }
      else if (which === 0 || which === 1) {
        const [field, key] = which === 0 ? (["title", "summary"] as const) : (["description", "description"] as const);
        // Now and then, while the task is not held, a person puts back a text Jira had earlier (an undo): it is Jira's whoever typed it last, and goes with a level.
        const earlier = [...taken].filter((x) => x.startsWith(which === 0 ? "jt" : "jd"));
        const back = earlier.length > 0 && !modelRestricted && r.chance(0.35) ? earlier[r.below(earlier.length)] : undefined;
        const t = back ?? ptoken(which === 0 ? "t" : "d");
        await edit(field, t);
        if (back) { delete lastLocal[field]; count(`${field}s put back to a text of Jira's`); } else lastLocal[field] = t;
      }
      else if (which === 2) { const t = ptoken("l"); await edit("labels", [...(task.labels ?? []), t]); lastLocal[`label ${t}`] = t; }
      else if (which === 3 && (task.labels ?? []).length > 0) {
        const gone = (task.labels as string[])[r.below(task.labels.length)];
        await edit("labels", (task.labels as string[]).filter((l) => l !== gone));
        personRemoved.add(gone);
        delete lastLocal[`label ${gone}`];
      }
      count("local edits");
    } else if (pick < 26) {
      op = "jira edit";
      const which = r.below(4);
      if (which === 3) { const to = (["todo", "prog", "done"] as const).filter((x) => x !== j.status); j.status = to[r.below(to.length)]; startKept = false; count("status moves in Jira"); }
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
      let fields = ["title", "description", "labels", "status"].filter(() => r.chance(0.7));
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
      await w.t.action(internal.issueSync.pushTask, { task_id: id, fields });
      refuseNth = 0;
      unanswer = 0;
      await drain();
      if (lost) count("unanswered writes");
      count("pushes");
      if (refused) count(`pushes met a ${refuseWith === 429 ? "rate limit" : "refusal"} at request ${nth}`);
      // (h) a push that failed after its title went: the next title typed here is not taken for Jira's change, and goes out. It comes before any
      // read of the issue, which would record the title Jira holds and hide a push that stamped nothing (the reads of (e) are left out of such a push).
      if ((refused || lost) && !bothField && puts.slice(putsBefore).some((p) => p.fields?.summary !== undefined) && fields.includes("title") && !modelRestricted && !j.restricted) {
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
      if (mid.length > 0 && wrote.size > 0 && !held.external.restricted && !modelRestricted) {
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
      for (const f of ["summary", "description"] as const) if (before[f] !== j[f] && jiraTokens.has(before[f]) && !known.has(before[f])) throw new Error(`seed ${seed} step ${step}: a push replaced the unread ${f} ${before[f]} in Jira`);
      fail = false;
    } else if (pick < 56) {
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
      } else if (!late && !out?.skipped && !statusOurs && !wasGone && !j.restricted && !now.external.restricted) {
        count("f: reads of the status checked");
        if (now.status !== TASK_STATUS[j.status]) throw new Error(`seed ${seed} step ${step}: the status ${now.status} here after a read of ${j.status} in Jira that nobody here edited`);
      }
      if (mode === 9) { await read(snap); count("doubled reads"); }
    } else if (pick < 62) {
      // A delivery for a comment, at any time: the issue it carries is read as any read is, and the comment goes in with it.
      op = "comment delivery";
      const snap = r.chance(0.2) && snapshots.length > 1 ? snapshots[r.below(snapshots.length)] : j;
      const c = { id: `c${n}`, author: { displayName: "Bob" }, body: adf(jtoken("c")), created: jt(clock) };
      const [clockBefore, restrictedBefore] = [newest, modelRestricted];
      const out = await read(snap, [c], { comment_only: true });
      // A comment-only read of a task that is not restricted takes the comment and nothing of the issue, so it is no newer read of it (Jira's own
      // deliveries are never comment-only: this is the engine's rule for the providers whose are).
      if (!restrictedBefore) newest = clockBefore;
      count("comment deliveries");
      if (out?.skipped) count(`comment deliveries skipped (${out.skipped})`);
    } else if (pick < 68) {
      // What starting a session on the task writes (tasks.spawnSessionForTask): a title cut from the task's, its short title made from that,
      // the link both ways. The brief it queues is the session's own and out of what a restriction reaches (issue-sync.md S14).
      op = "session";
      await w.t.run(async (ctx: any) => {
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
        // What the mutations that write a comment do (tasks.ts): the row, then `schedulePushComment`, which decides from the task as it stands.
        const allowed: boolean = await w.t.run(async (ctx: any) => {
          const cid = await insertTaskComment(ctx, id, { author: "Ana", text: t, comment_type: "note" });
          await schedulePushComment(ctx, await ctx.db.get(id), cid);
          return !(await ctx.db.get(cid)).external?.not_sent;
        });
        if (allowed === (modelRestricted || away)) throw new Error(`seed ${seed} step ${step}: a comment is ${allowed ? "" : "not "}allowed to go while the task is ${modelRestricted ? "restricted" : away ? "filed elsewhere" : "free"}`);
        commentTokens.set(t, allowed);
        // Posting a comment looks at the issue's project: that read is no push of the task's fields, and takes nothing out.
        const saw = sawLevel;
        await drain();
        sawLevel = saw;
        refuseNth = 0;
        askedComments.set(t, { refused, allowed, gone: !!(await row()).external.gone });
        count(allowed ? "comments asked" : "comments asked while restricted");
      }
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
      deleted = true;
      await deliver(w, a, "jira:issue_deleted");
      goneStamp = clock;
      deleted = false;
      // The issue is back (moved away and returned): Jira stamps a change, newer than the time the deletion was marked at.
      j.updated = Math.max(clock + 1, j.updated + 1);
      snapshots.push({ ...j, labels: [...j.labels] });
      wasGone = true;
      count("deletions");
    } else {
      op = "wait";
      clock += 60_000;
      await continuations();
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
  // and the issue hold the same title, description and labels, whatever was typed here and whatever Jira did on the way. A field that
  // differs for good is a push that never took or a read that never converged.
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
    await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["title", "description", "labels", "status"] });
    await drain();
  }
  clock += 5000;
  setSystemTime(clock);
  await read(j);
  await drain();
  // No note codecast wrote for itself reached Jira. A comment a person wrote while the task was restricted never did, and one written when it was not did
  // unless a request of it was refused (a post that was refused is not retried by itself).
  const end = await row();
  const sent = posted.join("\n");
  for (const t of noteTokens) if (sent.includes(t)) throw new Error(`seed ${seed}: the note ${t} codecast wrote for itself was sent to Jira`);
  for (const [t, ask] of askedComments) {
    count("comments asked checked");
    if (!ask.allowed && sent.includes(t)) throw new Error(`seed ${seed}: the comment ${t} written while the task was restricted reached Jira`);
    if (ask.allowed && !ask.refused && !ask.gone && !sent.includes(t)) throw new Error(`seed ${seed}: the comment ${t} a person wrote while the task was not restricted never reached Jira`);
    if (sent.includes(t)) count("comments asked that reached Jira");
  }
  count("runs that converged");
  expect(end.external.restricted).toBeUndefined();
  const same = (x: string[] | undefined, y: string[]) => [...(x ?? [])].sort().join(" ") === [...y].sort().join(" ");
  if (end.title !== j.summary) throw new Error(`seed ${seed}: the title ${end.title} here and ${j.summary} in Jira differ for good`);
  if ((end.description ?? "") !== j.description) throw new Error(`seed ${seed}: the description ${end.description} here and ${j.description} in Jira differ for good`);
  const backlogLeft = !!startsIn[seed] && startKept && j.status === startsIn[seed] && end.status === "open";
  if (end.status !== TASK_STATUS[j.status] && !backlogLeft && !wasGone && !end.external.last_error) throw new Error(`seed ${seed}: the status ${end.status} here and ${j.status} in Jira differ for good, and no note says why`);
  if (end.status !== TASK_STATUS[j.status] && !backlogLeft) count("runs that ended with a note on the status");
  if (!same(end.labels, j.labels)) throw new Error(`seed ${seed}: the labels ${JSON.stringify(end.labels)} here and ${JSON.stringify(j.labels)} in Jira differ for good`);
}

// JIRA_INVARIANT_SEEDS=5,6,7 runs those seeds in place of the fixed ones (to replay one, or to try new ones; the counts below are those of the fixed runs).
const only = process.env.JIRA_INVARIANT_SEEDS?.split(",").map(Number);

test("random steps keep the promises, over several runs", async () => {
  if (only) {
    for (const seed of only) await run(seed, 140);
    console.log(`jira invariant run: ${JSON.stringify(counts)}`);
    expect(counts["runs that converged"]).toBe(only.length);
    return;
  }
  for (const seed of [11, 29, 47, 83, 131, 197]) await run(seed, 140);
  console.log(`jira invariant run: ${JSON.stringify(counts)}`);
  expect(counts["steps"]).toBe(6 * 140);
  expect(counts["levels set"]).toBeGreaterThan(10);
  expect(counts["levels lifted"]).toBeGreaterThan(5);
  expect(counts["a: checks while restricted"]).toBeGreaterThan(50);
  expect(counts["sessions started"]).toBeGreaterThan(20);
  expect(counts["comment deliveries"]).toBeGreaterThan(20);
  expect(counts["levels found by a push"]).toBeGreaterThan(0);
  // What the later rounds add: limits met by pulls and pushes at any request, continuations after a wait, older reads, notes under a level, the writes and the lifts checked.
  expect(counts["w: writes checked"]).toBeGreaterThan(50);
  expect(counts["l: lifts checked"]).toBeGreaterThan(5);
  expect(counts["l: replaced texts kept"]).toBeGreaterThan(0);
  expect(counts["pulls that met a limit"]).toBeGreaterThan(5);
  expect(counts["continuations that ran"]).toBeGreaterThan(1);
  expect(counts["continuations of a paused source that stopped"]).toBeGreaterThan(0);
  expect(counts["h: titles typed after a half push checked"]).toBeGreaterThan(0);
  expect(counts["k: older reads checked"]).toBeGreaterThan(0);
  expect(counts["unanswered writes"]).toBeGreaterThan(0);
  expect(counts["titles put back to a text of Jira's"]).toBeGreaterThan(0);
  expect(counts["descriptions put back to a text of Jira's"]).toBeGreaterThan(0);
  expect(counts["f: first reads of a start in another status checked"]).toBe(3);
  expect(counts["notes written while restricted"]).toBeGreaterThan(3);
  expect(counts["comments asked while restricted"]).toBeGreaterThan(3);
  expect(counts["comments asked that reached Jira"]).toBeGreaterThan(5);
  // The moves away and back, the deletions and the comments a person wrote that carry the mark or not.
  expect(counts["moves away"]).toBeGreaterThan(5);
  expect(counts["moves back"]).toBeGreaterThan(5);
  expect(counts["deletions"]).toBeGreaterThan(5);
  expect(counts["c: person's comments checked"]).toBeGreaterThan(100);
}, only ? 3_600_000 : 300_000);
