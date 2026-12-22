// Four promises of the Jira sync, held over a long run of random steps (issue-sync.md S14), on a small fake Jira that keeps its own
// time and applies the writes it is sent. The steps are local edits of the title, the description and the labels (written as the
// task mutations write them, history row and push included), edits in Jira, pushes (some refused with a 429), reads that are late or
// arrive twice, comment deliveries, sessions started from the task, a security level set on the issue and lifted again. The run is
// fixed by its seed, so a failure names the step and can be replayed. Every text Jira gives is a marked string, new per edit. After every step:
//   (a) while the issue is restricted, no text that came from Jira is in ANY table of the database, so a copy made somewhere new is found,
//   (b) nothing a person wrote is gone without a trace (it is on the task, or in a row of its history),
//   (c) a push never takes from Jira a value no read of ours had seen and no person here removed,
//   (e) a read fetched while a push ran (between its writes) does not undo what the push wrote,
//   (f) a task whose status nobody here ever edited holds the status Jira holds after every read of the issue as it stands.
// Some runs start from a task made here and pushed as a new issue, the others from an imported issue. The status moves on both sides too.
// At the end (d): with the level lifted and nothing refused, the task and the issue hold the same title, description, labels and status.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { byUser, recordTaskChange } from "./lib/taskHistory";
import { patchTask } from "./lib/taskWrite";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { LEVEL, everywhere } from "./jiraLift.testkit";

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

type Status = "todo" | "prog" | "done";
type Jira = { summary: string; description: string; labels: string[]; restricted: boolean; updated: number; status: Status };
const STATUS = {
  todo: { id: "s-11", name: "To Do", statusCategory: { key: "new" } },
  prog: { id: "s-31", name: "In Progress", statusCategory: { key: "indeterminate" } },
  done: { id: "s-41", name: "Done", statusCategory: { key: "done" } },
};
const TASK_STATUS: Record<Status, string> = { todo: "open", prog: "in_progress", done: "done" };
const MOVES: Record<string, Status> = { "11": "todo", "31": "prog", "41": "done" };
const created = new Set([29, 83, 197]);
const counts: Record<string, number> = {};
const count = (k: string, by = 1) => { counts[k] = (counts[k] ?? 0) + by; };

async function run(seed: number, steps: number) {
  const madeHere = created.has(seed);
  const r = rng(seed);
  let clock = Date.parse("2026-12-10T12:00:00Z");
  const jiraTokens = new Set<string>();
  const personTokens = new Set<string>();
  const personRemoved = new Set<string>();
  const known = new Set<string>();
  let n = 0;
  const jtoken = (kind: string) => { const t = `j${kind}${seed}n${n++}x`; jiraTokens.add(t); return t; };
  const ptoken = (kind: string) => { const t = `p${kind}${seed}n${n++}x`; personTokens.add(t); return t; };
  const j: Jira = madeHere ? { summary: ptoken("t"), description: "", labels: [], restricted: false, updated: clock, status: "todo" } : { summary: jtoken("t"), description: jtoken("d"), labels: [jtoken("l")], restricted: false, updated: clock, status: "todo" };
  let fail = false;
  // A push (the one a local edit schedules too) that read the issue while it was restricted and the task not yet: it took the task out at once,
  // with the time Jira gives the issue's last change.
  let sawLevel = false;
  const puts: any[] = [];
  let moves = 0;
  // What Jira held after each write of the push that is running: a read fetched between two of its writes shows one of these.
  let mid: Jira[] = [];
  const raw = (s: Jira = j) => issue({}, { summary: s.summary, description: adf(s.description), labels: s.labels, status: STATUS[s.status], ...(s.restricted ? { security: LEVEL } : {}), updated: jt(s.updated) });
  const fake = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") { if (j.restricted) sawLevel = true; return { body: raw() }; }
    if (c.method === "GET" && c.path === "/rest/api/3/project/10000") return { body: { id: "10000", key: "ENG", issueTypes: [{ id: "10002", name: "Task", subtask: false, hierarchyLevel: 0 }] } };
    if (c.method === "GET" && c.path.endsWith("/transitions")) return { body: { transitions: [transition("11", "Back", "To Do", "new"), transition("31", "Start", "In Progress", "indeterminate"), transition("41", "Finish", "Done", "done")] } };
    if (fail && c.method !== "GET") return { status: 429, body: {} };
    if (c.method === "POST" && c.path === "/rest/api/3/issue") { j.updated = clock; return { status: 201, body: { id: "10001", key: "ENG-7" } }; }
    if (c.method === "POST" && c.path.endsWith("/transitions")) {
      j.status = MOVES[c.body.transition.id];
      j.updated = clock + 100;
      moves++;
      mid.push({ ...j, labels: [...j.labels] });
      return { status: 204 };
    }
    if (c.method === "PUT" && c.path === "/rest/api/3/issue/10001") {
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
  }));
  const inner = fake.fetch;
  // The answer to a write takes a moment, and Jira stamped it when it arrived.
  globalThis.fetch = (async (input: any, init: any) => { const res = await inner(input, init); if (init?.method === "PUT" || (init?.method === "POST" && String(input).endsWith("/transitions"))) { clock += 200; setSystemTime(clock); } return res; }) as typeof fetch;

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
  const snapshots: Jira[] = [{ ...j, labels: [...j.labels] }];
  const row = () => w.task(id);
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
  let modelRestricted = false;
  let modelAt = 0;
  let modelLifted = 0;
  const read = async (snap: Jira, comments: any[] = [], extra: Record<string, unknown> = {}) => {
    const out: any = await w.apply(a.source, raw(snap), comments, undefined, extra);
    if (snap.restricted && snap.updated > modelLifted) { modelRestricted = true; modelAt = Math.max(modelAt, snap.updated); }
    else if (!snap.restricted && modelRestricted && snap.updated > modelAt) { modelRestricted = false; modelLifted = snap.updated; }
    if (!out?.skipped) for (const t of [snap.summary, snap.description, ...snap.labels]) known.add(t);
    return out;
  };
  const tokensIn = (text: string) => text.match(/[jp][tdlc]\d+n\d+x/g) ?? [];

  const check = async (step: number, op: string) => {
    const task = await row();
    // The tables a task's content reaches. The records Convex keeps of a scheduled job's arguments are not here: they are the system's own
    // and expire by themselves (issue-sync.md S14, "Not reached").
    const dump = await everywhere(w, id);
    const here = new Set(tokensIn(dump));
    // (a)
    expect(!!task.external.restricted).toBe(modelRestricted);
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
  };

  for (let step = 1; step <= steps; step++) {
    clock += 1000 + r.below(5000);
    setSystemTime(clock);
    const pick = r.below(100);
    let op = "";
    if (pick < 14) {
      op = "local edit";
      const task = await row();
      const which = r.below(6);
      if (which >= 4) { const st = (["open", "in_progress", "done"] as const)[r.below(3)]; await edit("status", st); statusOurs = true; count("status edits here"); }
      else if (which === 0) { const t = ptoken("t"); await edit("title", t); lastLocal.title = t; }
      else if (which === 1) { const t = ptoken("d"); await edit("description", t); lastLocal.description = t; }
      else if (which === 2) { const t = ptoken("l"); await edit("labels", [...(task.labels ?? []), t]); lastLocal[`label ${t}`] = t; }
      else if (which === 3 && (task.labels ?? []).length > 0) {
        const gone = (task.labels as string[])[r.below(task.labels.length)];
        await edit("labels", (task.labels as string[]).filter((l) => l !== gone));
        personRemoved.add(gone);
        delete lastLocal[`label ${gone}`];
      }
      count("local edits");
    } else if (pick < 30) {
      op = "jira edit";
      const which = r.below(4);
      if (which === 3) { j.status = (["todo", "prog", "done"] as const).filter((x) => x !== j.status)[r.below(2)]; count("status moves in Jira"); }
      else if (which === 0) j.summary = jtoken("t");
      else if (which === 1) j.description = jtoken("d");
      else if (r.chance(0.7) || j.labels.length === 0) j.labels = [...j.labels, jtoken("l")];
      else j.labels = j.labels.slice(1);
      j.updated = clock;
      snapshots.push({ ...j, labels: [...j.labels] });
      count("jira edits");
    } else if (pick < 48) {
      op = "push";
      let bothField = "";
      let fields = ["title", "description", "labels", "status"].filter(() => r.chance(0.7));
      if (fields.length === 0) fields.push("labels");
      if (r.chance(0.12)) {
        // The title or the description is changed in Jira, and before anyone here has read it, edited here too: the push cannot send ours.
        const field = r.chance(0.5) ? "title" : "description";
        if (field === "title") j.summary = jtoken("t"); else j.description = jtoken("d");
        j.updated = clock;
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
      fail = bothField ? false : r.chance(0.2);
      if (fail) count("pushes refused with a 429");
      const before = { ...j, labels: [...j.labels] };
      mid = [];
      const [putsBefore, movesBefore] = [puts.length, moves];
      await w.t.action(internal.issueSync.pushTask, { task_id: id, fields });
      await drain();
      count("pushes");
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
      if (bothField && !modelRestricted && !j.restricted) {
        const out: any = await read(j);
        await drain();
        const now = await row();
        if (!out?.skipped && !now.external.restricted) {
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
    } else if (pick < 66) {
      op = "read";
      const mode = r.below(10);
      const snap = mode < 2 && snapshots.length > 1 ? snapshots[r.below(snapshots.length)] : j;
      const late = snap !== j;
      if (late) count("late reads");
      const out = await read(snap);
      count("reads");
      if (out?.skipped) count(`reads skipped (${out.skipped})`);
      // (f) the status of a task nobody here edited is Jira's after a read of the issue as it stands.
      const now = await row();
      if (!late && !out?.skipped && !statusOurs && !j.restricted && !now.external.restricted) {
        count("f: reads of the status checked");
        if (now.status !== TASK_STATUS[j.status]) throw new Error(`seed ${seed} step ${step}: the status ${now.status} here after a read of ${j.status} in Jira that nobody here edited`);
      }
      if (mode === 9) { await read(snap); count("doubled reads"); }
    } else if (pick < 74) {
      // A delivery for a comment, at any time: the issue it carries is read as any read is, and the comment goes in with it.
      op = "comment delivery";
      const snap = r.chance(0.2) && snapshots.length > 1 ? snapshots[r.below(snapshots.length)] : j;
      const c = { id: `c${n}`, author: { displayName: "Bob" }, body: adf(jtoken("c")), created: jt(clock) };
      const out = await read(snap, [c], { comment_only: true });
      count("comment deliveries");
      if (out?.skipped) count(`comment deliveries skipped (${out.skipped})`);
    } else if (pick < 82) {
      // What starting a session on the task writes (tasks.spawnSessionForTask): a title cut from the task's, its short title made from that,
      // the link both ways. The brief it queues is the session's own and out of what a restriction reaches (issue-sync.md S14).
      op = "session";
      await w.t.run(async (ctx: any) => {
        const task = await ctx.db.get(id);
        const conversation = await ctx.db.insert("conversations", { user_id: a.user, team_id: a.team, session_id: `s${n++}`, agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0, is_private: false, team_visibility: "full", active_task_id: id, title: task.title.slice(0, 80), ...(r.chance(0.5) ? { short_title: `S ${task.title.slice(0, 30)}` } : {}), ...(r.chance(0.3) ? { earlier_titles: [task.title.slice(0, 80)] } : {}) });
        await ctx.db.patch(id, { conversation_ids: [...(task.conversation_ids ?? []), conversation], first_linked_conversation: task.first_linked_conversation ?? conversation });
      });
      count("sessions started");
    } else if (pick < 92) {
      op = j.restricted ? "lift" : "restrict";
      j.restricted = !j.restricted;
      j.updated = clock;
      snapshots.push({ ...j, labels: [...j.labels] });
      count(j.restricted ? "levels set" : "levels lifted");
      // The next read of the issue finds it so (a delivery, or the pull after), or a push does first.
      if (r.chance(0.6)) await read(j);
    } else {
      op = "wait";
      clock += 60_000;
    }
    await drain();
    if (sawLevel && !modelRestricted && j.restricted && j.updated > modelLifted) { modelRestricted = true; modelAt = Math.max(modelAt, j.updated); count("levels found by a push"); }
    sawLevel = false;
    await check(step, op);
    count("steps");
  }

  // The run ends with the level lifted and nothing refused: what is still to be sent is sent, and Jira's own moves are read. Then the task
  // and the issue hold the same title, description and labels, whatever was typed here and whatever Jira did on the way. A field that
  // differs for good is a push that never took or a read that never converged.
  clock += 5000;
  setSystemTime(clock);
  // Jira's own time of its last change stays: a level lifted is a change too, and the only one dated now.
  if (j.restricted) j.updated = clock;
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
  const end = await row();
  count("runs that converged");
  expect(end.external.restricted).toBeUndefined();
  const same = (x: string[] | undefined, y: string[]) => [...(x ?? [])].sort().join(" ") === [...y].sort().join(" ");
  if (end.title !== j.summary) throw new Error(`seed ${seed}: the title ${end.title} here and ${j.summary} in Jira differ for good`);
  if ((end.description ?? "") !== j.description) throw new Error(`seed ${seed}: the description ${end.description} here and ${j.description} in Jira differ for good`);
  if (end.status !== TASK_STATUS[j.status] && !end.external.last_error) throw new Error(`seed ${seed}: the status ${end.status} here and ${j.status} in Jira differ for good, and no note says why`);
  if (end.status !== TASK_STATUS[j.status]) count("runs that ended with a note on the status");
  if (!same(end.labels, j.labels)) throw new Error(`seed ${seed}: the labels ${JSON.stringify(end.labels)} here and ${JSON.stringify(j.labels)} in Jira differ for good`);
}

test("random steps keep the four promises, over several runs", async () => {
  for (const seed of [11, 29, 47, 83, 131, 197]) await run(seed, 140);
  console.log(`jira invariant run: ${JSON.stringify(counts)}`);
  expect(counts["steps"]).toBe(6 * 140);
  expect(counts["levels set"]).toBeGreaterThan(10);
  expect(counts["levels lifted"]).toBeGreaterThan(5);
  expect(counts["a: checks while restricted"]).toBeGreaterThan(50);
  expect(counts["sessions started"]).toBeGreaterThan(20);
  expect(counts["comment deliveries"]).toBeGreaterThan(20);
  expect(counts["levels found by a push"]).toBeGreaterThan(0);
}, 300_000);
