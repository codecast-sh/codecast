// How long attribution may hold the daemon's event loop. The daemon froze for 520 s of an hour on a Mac with thousands
// of transcripts (ct-116760): work every slice repeated (parsing the whole cache, listing every session folder) used the
// slice's budget up before the first read, so no slice ever read anything. Holds are counted as work between two
// pauses (files looked at, bytes read, parsed and written), which no load on the machine changes. Synthetic only.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { attributeEdits, attributeYielding, attributionSteps, BLOCK_BYTES, CACHE_VERSION, FILES_PER_STEP } from "./attribute";
import { claudeProjectDirName } from "../projectPathResolver";
import { updateSyncRecord } from "../syncLedger";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir";
isolateCodecastDirEachTest("cast-attr-hold-");

let base: string, root: string, savedHome: string | undefined;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "attr-hold-")));
  root = path.join(base, "app");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  savedHome = process.env.HOME;
  process.env.HOME = path.join(base, "home");
});
afterEach(() => {
  process.env.HOME = savedHome;
  fs.rmSync(base, { recursive: true, force: true });
});

const now = Date.now();
const call = (id: string, name: string, input: object, at: number) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, at: number) => JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const paths = Array.from({ length: 20 }, (_, i) => `f${i}.ts`);

/** `n` synced sessions, a third with a subagent, each writing a file or two and running commands whose spans fill the cache. */
function sessions(n: number) {
  const dir = path.join(process.env.HOME!, ".claude", "projects", claudeProjectDirName(root));
  fs.mkdirSync(dir, { recursive: true });
  for (const p of paths) fs.writeFileSync(path.join(root, p), "x");
  for (let i = 0; i < n; i++) {
    const at = now - (n - i) * 1000;
    const lines = [call(`e${i}`, "Edit", { file_path: path.join(root, paths[i % 15]) }, at)];
    for (let j = 0; j < 10; j++) lines.push(call(`b${i}_${j}`, "Bash", { command: `bun scripts/gen${j}.ts` }, at + j), result(`b${i}_${j}`, at + j + 5));
    const file = path.join(dir, `s${i}.jsonl`);
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    updateSyncRecord(file, { conversationId: `conv_${i}` });
    if (i % 3) continue;
    fs.mkdirSync(path.join(dir, `s${i}`, "subagents"), { recursive: true });
    fs.writeFileSync(path.join(dir, `s${i}`, "subagents", "agent-a.jsonl"), `${call("w", "Write", { file_path: path.join(root, paths[i % 15]) }, at + 50)}\n`);
  }
}

/** Project folders of `n` worktrees of the checkout, each holding a transcript and no session folder. */
function worktreeFolders(n: number) {
  const dir = path.join(process.env.HOME!, ".claude", "projects");
  for (let i = 0; i < n; i++) {
    fs.mkdirSync(path.join(dir, `${claudeProjectDirName(root)}-wt${i}`), { recursive: true });
    fs.writeFileSync(path.join(dir, `${claudeProjectDirName(root)}-wt${i}`, "s.jsonl"), "");
  }
}

/** The most of each kind of work done between two pauses of one attribution. */
function longestHold(opts = {}) {
  const most = { files: 0, bytes: 0 };
  let step = { files: 0, bytes: 0 };
  const sum = (n: number) => { step.bytes += n; };
  const real = { stat: fs.statSync, list: fs.readdirSync, read: fs.readSync, whole: fs.readFileSync, write: fs.writeFileSync, parse: JSON.parse };
  const spies = [
    spyOn(fs, "statSync").mockImplementation(((...a: any[]) => { step.files++; return (real.stat as any)(...a); }) as any),
    spyOn(fs, "readdirSync").mockImplementation(((...a: any[]) => { step.files++; return (real.list as any)(...a); }) as any),
    spyOn(fs, "readSync").mockImplementation(((...a: any[]) => { const got = (real.read as any)(...a); sum(got); return got; }) as any),
    spyOn(fs, "readFileSync").mockImplementation(((...a: any[]) => { const got = (real.whole as any)(...a); sum(got.length); return got; }) as any),
    spyOn(fs, "writeFileSync").mockImplementation(((...a: any[]) => { sum(a[1].length); return (real.write as any)(...a); }) as any),
    spyOn(JSON, "parse").mockImplementation(((text: string, r: any) => { sum(text.length); return real.parse(text, r); }) as any),
  ];
  try {
    for (const steps = attributionSteps(root, paths, { since: 0, now, ...opts }); ;) {
      step = { files: 0, bytes: 0 };
      const r = steps.next();
      most.files = Math.max(most.files, step.files);
      most.bytes = Math.max(most.bytes, step.bytes);
      if (r.done) return { most, attribution: r.value };
    }
  } finally {
    for (const s of spies) s.mockRestore();
  }
}

const said = (a: ReturnType<typeof attributeEdits>) => ({
  owners: [...a.owners].map(([p, s]) => [p, s.conversationId, s.edits.get(p)]).sort(),
  sessions: a.sessions.map((s) => ({ ...s, edits: [...s.edits].sort() })),
  unproven: [...a.unproven].sort(),
});

describe("one hold of the loop", () => {
  test("does a bounded piece of work however many transcripts there are, cold, warm and after an append", () => {
    sessions(1500);
    worktreeFolders(600);
    const bounded = ({ most }: ReturnType<typeof longestHold>) => {
      expect(most.files).toBeLessThanOrEqual(FILES_PER_STEP * 4);
      // A block is read, then parsed: twice its size, and the lines either side of it.
      expect(most.bytes).toBeLessThanOrEqual(BLOCK_BYTES * 3);
    };
    const cold = longestHold();
    bounded(cold);
    expect(cold.attribution.scanned).toBe(2000);
    // The cache is far larger than one block, so a load or save in one piece would show.
    const cache = path.join(process.env.CODECAST_DIR!, "cache", "land-attribution");
    expect(fs.statSync(path.join(cache, fs.readdirSync(cache)[0])).size).toBeGreaterThan(BLOCK_BYTES * 4);
    const warm = longestHold();
    bounded(warm);
    expect(warm.attribution.scanned).toBe(0);
    expect(said(warm.attribution)).toEqual(said(cold.attribution));
    fs.appendFileSync(path.join(process.env.HOME!, ".claude", "projects", claudeProjectDirName(root), "s7.jsonl"), `${call("late", "Edit", { file_path: path.join(root, "f3.ts") }, now)}\n`);
    const appended = longestHold();
    bounded(appended);
    expect(appended.attribution.owners.get("f3.ts")?.conversationId).toBe("conv_7");
  }, 60_000);

  test("ends as soon as the slice is spent, and the time others had the loop counts against nothing", async () => {
    sessions(60);
    let t = 1_000_000, held = 0, longest = 0, turns = 0;
    // Each look at the clock is 1 ms of work; a turn given back takes a minute.
    const clock = () => { t++; held++; return t; };
    const giveBack = async () => { longest = Math.max(longest, held); held = 0; turns++; t += 60_000; };
    const a = await attributeYielding(root, paths, { since: 0, now, budgetMs: 100_000, sliceMs: 25, clock, giveBack });
    expect(turns).toBeGreaterThan(3);
    // The slice, and the looks one step takes at the clock.
    expect(longest).toBeLessThanOrEqual(35);
    expect(a.partial).toBeUndefined();
    expect(a.tookMs).toBeLessThan(60_000);
    expect(said(a)).toEqual(said(attributeEdits(root, paths, { since: 0, now })));
  });

  test("a call whose budget is gone by its first read still reads one transcript, so calls always reach the end", () => {
    sessions(6);
    let calls = 0, t = 0;
    let a: ReturnType<typeof attributeEdits>;
    do a = attributeEdits(root, paths, { since: 0, now, budgetMs: 1, clock: () => (t += 1000) }); while (++calls < 50 && a.partial);
    expect(a.partial).toBeUndefined();
    expect(calls).toBe(8);
    expect(said(a)).toEqual(said(attributeEdits(root, paths, { since: 0, now })));
  });
});

describe("the cache", () => {
  const cacheDir = () => path.join(process.env.CODECAST_DIR!, "cache", "land-attribution");

  test("the one document older versions kept is split by checkout once, without reading the transcripts again", () => {
    sessions(3);
    attributeEdits(root, paths, { since: 0, now });
    const [head, ...rest] = fs.readFileSync(path.join(cacheDir(), fs.readdirSync(cacheDir())[0]), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(head).toEqual({ version: CACHE_VERSION, root });
    fs.rmSync(cacheDir(), { recursive: true });
    const old = `${cacheDir()}.json`;
    fs.writeFileSync(old, JSON.stringify({ version: CACHE_VERSION, roots: { [root]: Object.fromEntries(rest), [path.join(base, "gone")]: {} } }));
    expect(attributeEdits(root, paths, { since: 0, now }).scanned).toBe(0);
    expect(fs.existsSync(old)).toBe(false);
    // A checkout no longer on disk is not carried over.
    expect(fs.readdirSync(cacheDir())).toHaveLength(1);
  });

  test("nothing new to read writes nothing, and a cache cut short costs only the transcript it lost", () => {
    sessions(3);
    const first = attributeEdits(root, paths, { since: 0, now });
    const file = path.join(cacheDir(), fs.readdirSync(cacheDir())[0]);
    const inode = fs.statSync(file).ino;
    attributeEdits(root, paths, { since: 0, now });
    expect(fs.statSync(file).ino).toBe(inode);
    fs.writeFileSync(file, fs.readFileSync(file, "utf-8").slice(0, -20));
    const again = attributeEdits(root, paths, { since: 0, now });
    expect(again.scanned).toBe(1);
    expect(said(again)).toEqual(said(first));
  });
});

test("a line longer than a block is read whole, and what follows it too", () => {
  sessions(1);
  const file = path.join(process.env.HOME!, ".claude", "projects", claudeProjectDirName(root), "s0.jsonl");
  const long = JSON.stringify({ type: "user", message: { role: "user", content: "é".repeat(BLOCK_BYTES * 2) } });
  fs.appendFileSync(file, `${long}\n${call("z", "Edit", { file_path: path.join(root, "f19.ts") }, now)}\n${"{\"cut"}`);
  expect(attributeEdits(root, paths, { since: 0, now }).owners.get("f19.ts")?.conversationId).toBe("conv_0");
});
