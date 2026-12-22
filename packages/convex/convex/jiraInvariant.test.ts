// Three promises of the Jira sync, held over a long run of random steps (issue-sync.md S14), on a small fake Jira that keeps its own
// time and applies the writes it is sent. The steps are local edits of the title, the description and the labels, edits in Jira,
// pushes (some refused with a 429), reads that are late or arrive twice, a security level set on the issue and lifted again. The
// run is fixed by its seed, so a failure names the step and can be replayed. After every step:
//   (a) while the issue is restricted, no text that came from Jira is anywhere in the database,
//   (b) nothing a person wrote is gone without a trace (it is on the task, or in a row of its history),
//   (c) a push never takes from Jira a value no read of ours had seen and no person here removed.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, jt, world } from "./jira.world.testkit";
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

type Jira = { summary: string; description: string; labels: string[]; restricted: boolean; updated: number };
const counts: Record<string, number> = {};
const count = (k: string, by = 1) => { counts[k] = (counts[k] ?? 0) + by; };

async function run(seed: number, steps: number) {
  const r = rng(seed);
  let clock = Date.parse("2026-12-10T12:00:00Z");
  const jiraTokens = new Set<string>();
  const personTokens = new Set<string>();
  const personRemoved = new Set<string>();
  const known = new Set<string>();
  let n = 0;
  const jtoken = (kind: string) => { const t = `j${kind}${seed}n${n++}x`; jiraTokens.add(t); return t; };
  const ptoken = (kind: string) => { const t = `p${kind}${seed}n${n++}x`; personTokens.add(t); return t; };
  const j: Jira = { summary: jtoken("t"), description: jtoken("d"), labels: [jtoken("l")], restricted: false, updated: clock };
  let fail = false;
  const puts: any[] = [];
  const raw = (s: Jira = j) => issue({}, { summary: s.summary, description: adf(s.description), labels: s.labels, ...(s.restricted ? { security: LEVEL } : {}), updated: jt(s.updated) });
  const fake = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: raw() };
    if (c.method === "GET" && c.path.endsWith("/transitions")) return { body: { transitions: [] } };
    if (fail) return { status: 429, body: {} };
    if (c.method === "PUT" && c.path === "/rest/api/3/issue/10001") {
      puts.push(c.body);
      const f = c.body.fields ?? {};
      if (f.summary !== undefined) j.summary = f.summary;
      if (f.description !== undefined) j.description = f.description === null ? "" : (f.description.content?.[0]?.content?.[0]?.text ?? "");
      for (const op of c.body.update?.labels ?? []) op.add ? (j.labels.includes(op.add) || j.labels.push(op.add)) : (j.labels = j.labels.filter((l) => l !== op.remove));
      j.updated = clock + 100;
      return { status: 204 };
    }
    return undefined;
  }));
  const inner = fake.fetch;
  // The answer to a write takes a moment, and Jira stamped it when it arrived.
  globalThis.fetch = (async (input: any, init: any) => { const res = await inner(input, init); if (init?.method === "PUT") clock += 200; return res; }) as typeof fetch;

  const w = await world();
  const a = await w.mk("alpha");
  setSystemTime(clock);
  await w.apply(a.source, raw());
  const [{ _id: id }] = await w.tasks();
  const snapshots: Jira[] = [{ ...j, labels: [...j.labels] }];
  const row = () => w.task(id);
  for (const t of [j.summary, j.description, ...j.labels]) known.add(t);
  const lastLocal: Record<string, string> = {};
  const drain = async () => { for (let i = 0; i < 4; i++) { await new Promise((done) => setTimeout(done, 0)); await w.t.finishInProgressScheduledFunctions(); } };
  // What the sync must hold to be true after the reads it has been given: restricted once a restricted read newer than the last lift has
  // landed, and lifted by an unrestricted read newer than that restricted one. A read older than the one that decided stays out.
  let modelRestricted = false;
  let modelAt = 0;
  let modelLifted = 0;
  const read = async (snap: Jira) => {
    const out: any = await w.apply(a.source, raw(snap));
    if (snap.restricted && snap.updated > modelLifted) { modelRestricted = true; modelAt = Math.max(modelAt, snap.updated); }
    else if (!snap.restricted && modelRestricted && snap.updated > modelAt) { modelRestricted = false; modelLifted = snap.updated; }
    if (!out?.skipped) for (const t of [snap.summary, snap.description, ...snap.labels]) known.add(t);
    return out;
  };
  const tokensIn = (text: string) => text.match(/[jp][tdl]\d+n\d+x/g) ?? [];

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
      for (const t of jiraTokens) if (here.has(t)) throw new Error(`seed ${seed} step ${step} (${op}): Jira's text ${t} is in the database while the task is restricted: ...${dump.slice(Math.max(0, dump.indexOf(t) - 160), dump.indexOf(t) + 60)}`);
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
    if (pick < 16) {
      op = "local edit";
      const task = await row();
      const which = r.below(4);
      if (which === 0) { const t = ptoken("t"); await w.patch(id, { title: t }); lastLocal.title = t; }
      else if (which === 1) { const t = ptoken("d"); await w.patch(id, { description: t }); lastLocal.description = t; }
      else if (which === 2) { const t = ptoken("l"); await w.patch(id, { labels: [...(task.labels ?? []), t] }); lastLocal[`label ${t}`] = t; }
      else if ((task.labels ?? []).length > 0) {
        const gone = (task.labels as string[])[r.below(task.labels.length)];
        await w.patch(id, { labels: (task.labels as string[]).filter((l) => l !== gone) });
        personRemoved.add(gone);
        delete lastLocal[`label ${gone}`];
      }
      count("local edits");
    } else if (pick < 34) {
      op = "jira edit";
      const which = r.below(3);
      if (which === 0) j.summary = jtoken("t");
      else if (which === 1) j.description = jtoken("d");
      else if (r.chance(0.7) || j.labels.length === 0) j.labels = [...j.labels, jtoken("l")];
      else j.labels = j.labels.slice(1);
      j.updated = clock;
      snapshots.push({ ...j, labels: [...j.labels] });
      count("jira edits");
    } else if (pick < 58) {
      op = "push";
      const fields = ["title", "description", "labels"].filter(() => r.chance(0.7));
      if (fields.length === 0) fields.push("labels");
      fail = r.chance(0.2);
      if (fail) count("pushes refused with a 429");
      const before = { ...j, labels: [...j.labels] };
      await w.t.action(internal.issueSync.pushTask, { task_id: id, fields });
      await drain();
      count("pushes");
      // (c) a value of Jira's that no read of ours saw, and that no person here removed, is still there.
      count("c: pushes checked");
      for (const l of before.labels) if (!j.labels.includes(l) && !personRemoved.has(l)) throw new Error(`seed ${seed} step ${step}: a push took the label ${l} from Jira`);
      for (const f of ["summary", "description"] as const) if (before[f] !== j[f] && jiraTokens.has(before[f]) && !known.has(before[f])) throw new Error(`seed ${seed} step ${step}: a push replaced the unread ${f} ${before[f]} in Jira`);
      fail = false;
    } else if (pick < 80) {
      op = "read";
      const mode = r.below(10);
      const snap = mode < 2 && snapshots.length > 1 ? snapshots[r.below(snapshots.length)] : j;
      const late = snap !== j;
      if (late) count("late reads");
      const out = await read(snap);
      count("reads");
      if (out?.skipped) count(`reads skipped (${out.skipped})`);
      if (mode === 9) { await read(snap); count("doubled reads"); }
    } else if (pick < 90) {
      op = j.restricted ? "lift" : "restrict";
      j.restricted = !j.restricted;
      j.updated = clock;
      snapshots.push({ ...j, labels: [...j.labels] });
      count(j.restricted ? "levels set" : "levels lifted");
      // The next read of the issue finds it so (a delivery, or the pull after).
      await read(j);
    } else {
      op = "wait";
      clock += 60_000;
    }
    await drain();
    await check(step, op);
    count("steps");
  }

  // The run ends with the level lifted and nothing refused. Three reads later the task holds what Jira holds, except where a person's own
  // text is still waiting to be sent: every label of Jira's is on the task (unless a person took it off), and the title and the description
  // are Jira's or the last thing a person typed.
  clock += 5000;
  setSystemTime(clock);
  j.restricted = false;
  j.updated = clock;
  for (let round = 0; round < 3; round++) {
    clock += 5000;
    setSystemTime(clock);
    await read(j);
    await drain();
  }
  const end = await row();
  count("runs that converged");
  expect(end.external.restricted).toBeUndefined();
  for (const l of j.labels) if (!personRemoved.has(l)) expect(end.labels ?? []).toContain(l);
  expect([j.summary, lastLocal.title]).toContain(end.title);
  expect([j.description, lastLocal.description, ""]).toContain(end.description ?? "");
}

test("random steps keep the three promises, over several runs", async () => {
  for (const seed of [11, 29, 47, 83, 131, 197]) await run(seed, 140);
  console.log(`jira invariant run: ${JSON.stringify(counts)}`);
  expect(counts["steps"]).toBe(6 * 140);
  expect(counts["levels set"]).toBeGreaterThan(10);
  expect(counts["levels lifted"]).toBeGreaterThan(5);
  expect(counts["a: checks while restricted"]).toBeGreaterThan(50);
}, 120_000);
