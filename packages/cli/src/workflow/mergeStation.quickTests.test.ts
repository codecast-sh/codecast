import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultExec } from "../lineMerge";
import { T, setup } from "./mergeStation.testkit";
import { stackMates } from "./landBatch";
import { fast, line, mate, onOrigin, subjects, type Setup } from "./mergeStation.batch.testkit";
import { QUICK_TESTS_FILE, readQuickTests } from "./quickTests";

// The repository's quick tests (quickTests.ts), run by `cast ship land` while it builds a batch: on the whole stack, and
// on the holder's own rebased tip when that is red or nothing is stacked, by real `bun test` runs in the station's own tree. A red holder
// takes a red CI verdict's exit 7 with no CI run spent; a red mate stays out and keeps its place; a test that cannot run
// or is red on main blames nobody.

delete process.env.task_id;

// Every tree here is reached through a link, as a Mac's /var is /private/var, and `bun test` prints the real path.
const real = mkdtempSync(join(tmpdir(), "quick-tests-"));
const savedTmp = process.env.TMPDIR;
symlinkSync(real, `${real}-link`);
process.env.TMPDIR = `${real}-link`;
afterAll(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
  for (const dir of [`${real}-link`, real]) rmSync(dir, { recursive: true, force: true });
});

// The rule each test stands on: at most `max` files under items/, as a fixed limit in a repository is.
const limit = (max: number, extra = "") => `import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
${extra}
test("at most ${max} items", () => { expect(readdirSync(import.meta.dir + "/items").length).toBeLessThanOrEqual(${max}); });
`;
const CONFIG = `[[test]]\nname = "limit"\nrun = "bun test ./limit.test.ts"\n`;

/** Main with one item, the limit test and the config naming it; the holder's change, and mates each adding `files`. */
function world(o: { max: number; config?: string | null; test?: string; holder?: string; mates?: Array<[run: string, file: string]>; items?: string[] }) {
  const s = setup();
  const main = s.onMain({ ...Object.fromEntries((o.items ?? ["items/one"]).map((f) => [f, "1\n"])), "limit.test.ts": o.test ?? limit(o.max), ...(o.config === null ? {} : { ".codecast/quick-tests.toml": o.config ?? CONFIG }) });
  const head = s.branch(o.holder ?? "feature.txt", "new\n");
  const mates = (o.mates ?? []).map(([run, file]) => mate(s, run, [[file, `${run}\n`]], `ct-${run.slice(4)}`));
  const pool = line(s, mates.map((m) => m.place));
  return { s, main, head, mates, pool, landed: () => subjects(s, `${main}..${s.originMain()}`), said: (text: string) => s.logged.some((l) => l.includes(text)) };
}
const blockers = (s: Setup) => s.casts().filter((c) => c[1] === "comment" && c.at(-1) === "blocker").map((c) => [c[2], c[3]]);

describe("cast ship land: the repository's quick tests", () => {
  test("a holder over the limit is red at once: exit 7 with the test's output on its task, no CI run, and its mate keeps its place", async () => {
    const w = world({ max: 1, holder: "items/holder", mates: [["run_2", "two.txt"]] });
    try {
      process.env.task_id = "ct-1";
      const r = await w.s.land(w.head, fast).finally(() => { delete process.env.task_id; });
      expect(r.code).toBe(7);
      expect(r.line).toContain("limit.test.ts:4  at most 1 items: expect(received).toBeLessThanOrEqual(expected) (Expected: <= 1; Received: 2)");
      expect(r.line).toContain("`bun test ./limit.test.ts` said:");
      expect(r.line).not.toContain("cast ci log");
      expect(blockers(w.s)).toEqual([["ct-1", r.line]]);
      expect(w.pool.asks).toEqual([]);
      expect(w.s.originMain()).toBe(w.main);
      expect(onOrigin(w.s, "refs/heads/land/run_2")).toBe(w.mates[0].sha);
      expect(onOrigin(w.s, "refs/heads/land-red/run_2")).toBe("");
    } finally { w.s.done(); }
  }, T);

  test("a mate over the limit stays out with a line naming it and the test, and the ones before and after it land on one CI run", async () => {
    const w = world({ max: 1, mates: [["run_2", "two.txt"], ["run_3", "items/three"], ["run_4", "four.txt"]] });
    try {
      const r = await w.s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(w.landed()).toEqual(["change: feature.txt", "run_2: two.txt", "run_4: four.txt"]);
      expect(w.pool.asks).toEqual([w.s.originMain()]);
      expect(w.said("ct-3 stays out of the batch and keeps its place in line: the batch fails a quick test with it: limit: limit.test.ts at most 1 items")).toBe(true);
      // No verdict yet: its own turn at the front gives it one.
      expect(onOrigin(w.s, "refs/heads/land/run_3")).toBe(w.mates[1].sha);
      expect(onOrigin(w.s, "refs/heads/land-red/run_3")).toBe("");
      expect(blockers(w.s)).toEqual([]);
    } finally { w.s.done(); }
  }, T);

  test("two changes that pass alone and fail together: the first lands, the second stays out", async () => {
    const w = world({ max: 2, holder: "items/holder", mates: [["run_2", "items/two"]] });
    try {
      const r = await w.s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(w.landed()).toEqual(["change: items/holder"]);
      expect(w.said("ct-2 stays out of the batch")).toBe(true);
      expect(onOrigin(w.s, "refs/heads/land/run_2")).toBe(w.mates[0].sha);
    } finally { w.s.done(); }
  }, T);

  test("two mates over the limits in a line of six: each is found and named, and the four others land on one CI run", async () => {
    const s = setup();
    try {
      s.onMain({ "items/a.txt": "a\n", "limit.test.ts": limit(1), "clean.test.ts": `import { expect, test } from "bun:test";\nimport { existsSync } from "fs";\ntest("no bad file", () => { expect(existsSync(import.meta.dir + "/bad.txt")).toBe(false); });\n`,
        ".codecast/quick-tests.toml": `[[test]]\nname = "items"\nrun = "bun test ./limit.test.ts"\n[[test]]\nname = "clean"\nrun = "bun test ./clean.test.ts"\n` });
      const main = s.main(), head = s.branch("feature.txt", "new\n");
      const files = ["two.txt", "bad.txt", "four.txt", "five.txt", "items/b.txt", "seven.txt"];
      const p = line(s, files.map((f, i) => mate(s, `run_${i + 2}`, [[f, "x\n"]]).place));
      expect((await s.land(head, fast)).code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt", "run_4: four.txt", "run_5: five.txt", "run_7: seven.txt"]);
      expect(p.asks.length).toBe(1);
      expect(s.logged.filter((l) => l.includes("the batch fails a quick test with it")).map((l) => /run_\d/.exec(l)![0]).sort()).toEqual(["run_3", "run_6"]);
    } finally { s.done(); }
  }, T);

  test("an assertion with a message of its own is a failed assertion too", async () => {
    const w = world({ max: 1, holder: "items/holder", test: limit(1).replace(".length)", '.length, "too many items")') });
    try {
      const r = await w.s.land(w.head, fast);
      expect(r.code).toBe(7);
      expect(r.line).toContain("too many items");
      expect(w.pool.asks).toEqual([]);
    } finally { w.s.done(); }
  }, T);

  test("a batch that passes runs each quick test once, on the whole stack, and all of them at the same time", async () => {
    // Each test ends only once the other has started, so one after another they would never pass.
    const meet = (mine: string, other: string) => `import { expect, test } from "bun:test";
import { existsSync, appendFileSync } from "node:fs";
test("meets the other", async () => {
  const at = process.env.QUICK_MEET + "/";
  appendFileSync(at + "${mine}", "ran\\n");
  for (let i = 0; i < 400 && !existsSync(at + "${other}"); i++) await Bun.sleep(25);
  expect(existsSync(at + "${other}")).toBe(true);
}, 20000);
`;
    const s = setup(), meetAt = mkdtempSync(join(tmpdir(), "quick-meet-"));
    process.env.QUICK_MEET = meetAt;
    try {
      s.onMain({ "one.test.ts": meet("one", "two"), "two.test.ts": meet("two", "one"),
        ".codecast/quick-tests.toml": `[[test]]\nname = "one"\nrun = "bun test ./one.test.ts"\n[[test]]\nname = "two"\nrun = "bun test ./two.test.ts"\n` });
      const main = s.main(), head = s.branch("feature.txt", "new\n");
      line(s, [mate(s, "run_2", [["two.txt", "x\n"]]).place, mate(s, "run_3", [["three.txt", "x\n"]]).place]);
      expect((await s.land(head, fast)).code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt", "run_3: three.txt"]);
      expect(["one", "two"].map((f) => readFileSync(join(meetAt, f), "utf-8"))).toEqual(["ran\n", "ran\n"]);
    } finally { delete process.env.QUICK_MEET; rmSync(meetAt, { recursive: true, force: true }); s.done(); }
  }, T);

  test("a batch slow to build goes to CI with the mates before its red one, and the ones after keep their places; a quick build takes them all", async () => {
    for (const [minutes, taken] of [[0, ["run_2", "run_4", "run_5"]], [3, ["run_2"]]] as const) {
      const w = world({ max: 9, mates: [["run_2", "two.txt"], ["run_3", "bad.txt"], ["run_4", "four.txt"], ["run_5", "five.txt"]] });
      try {
        for (const m of w.mates) w.s.git(w.s.work, "fetch", "-q", "origin", `refs/heads/land/${m.run}`);
        let clock = 0;
        const bad = (sha: string) => w.s.git(w.s.work, "ls-tree", "--name-only", sha).split("\n").includes("bad.txt");
        const { stacked } = await stackMates({ exec: defaultExec, at: w.s.work, onto: w.main, top: w.main, log: (l) => w.s.logged.push(l), undone: () => [], now: () => clock,
          mates: w.mates.map((m) => ({ v: 1, run: m.run, branch: `land/${m.run}`, sha: m.sha, holder: m.place.holder })),
          quick: async (sha) => { clock += minutes * 60_000; return bad(sha) ? { tests: "clean", names: ["clean"], brief: () => "" } : null; } });
        expect(stacked.map((b) => b.mate.run)).toEqual([...taken]);
        expect(w.said("its first 2 go to CI and the 2 after them keep their places")).toBe(minutes > 0);
      } finally { w.s.done(); }
    }
  }, T);

  test("a batch that takes too long to stack asks CI with the mates it has, though no test failed", async () => {
    const w = world({ max: 9, mates: [["run_2", "two.txt"], ["run_3", "three.txt"], ["run_4", "four.txt"]] });
    try {
      for (const m of w.mates) w.s.git(w.s.work, "fetch", "-q", "origin", `refs/heads/land/${m.run}`);
      let clock = 0;
      const { stacked } = await stackMates({ exec: defaultExec, at: w.s.work, onto: w.main, top: w.main, log: (l) => w.s.logged.push(l), now: () => clock,
        undone: () => { clock += 3 * 60_000; return []; }, quick: async () => null,
        mates: w.mates.map((m) => ({ v: 1, run: m.run, branch: `land/${m.run}`, sha: m.sha, holder: m.place.holder })) });
      expect(stacked.map((b) => b.mate.run)).toEqual(["run_2"]);
      expect(w.said("its first 2 go to CI and the 2 after them keep their places")).toBe(true);
    } finally { w.s.done(); }
  }, T);

  test("a test that cannot run blames nobody: no install, a throw, a command not there or a timeout is logged once and CI judges the batch", async () => {
    const cases: Array<[why: string, o: { test?: string; config?: string }]> = [
      ["with no failed assertion", { test: limit(1, `import "a-package-not-installed";`) }],
      ["with no failed assertion", { test: `import { test } from "bun:test";\ntest("throws", () => { throw new Error("expect(received) no"); });\n` }],
      ["exit 127", { config: `[[test]]\nname = "limit"\nrun = "no-such-command-here"\n` }],
      ["did not finish within 0.5s", { config: `[[test]]\nname = "limit"\nrun = "sleep 30 & sleep 30"\ntimeout_s = 0.5\n` }],
    ];
    for (const [why, o] of cases) {
      const w = world({ max: 1, holder: "items/holder", mates: [["run_2", "two.txt"]], ...o });
      try {
        const r = await w.s.land(w.head, fast);
        expect(r.code).toBe(0);
        expect(w.landed()).toEqual(["change: items/holder", "run_2: two.txt"]);
        expect(w.pool.asks.length).toBe(1);
        const said = w.s.logged.filter((l) => l.startsWith(`quick test "limit" could not run on `));
        expect(said.length).toBe(1);
        expect(said[0]).toContain(why);
      } finally { w.s.done(); }
    }
  }, T);

  test("a test already red on main blames nobody, while another failure of the same run still does", async () => {
    const two = `${limit(1)}test("no bad file", () => { expect(readdirSync(import.meta.dir).includes("bad.txt")).toBe(false); });\n`;
    const w = world({ max: 1, items: ["items/one", "items/over"], test: two, holder: "items/holder", mates: [["run_2", "items/two"], ["run_3", "bad.txt"]] });
    try {
      const r = await w.s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(w.landed()).toEqual(["change: items/holder", "run_2: items/two"]);
      expect(w.said(`only where main at ${w.main.slice(0, 10)} fails too; it blames nobody`)).toBe(true);
      expect(w.said("ct-3 stays out of the batch and keeps its place in line: the batch fails a quick test with it: limit: limit.test.ts no bad file")).toBe(true);
    } finally { w.s.done(); }
  }, T);

  test("no config, or the landing gate off: no quick test runs and the batch lands as before", async () => {
    for (const off of ["config", "gate"] as const) {
      const w = world({ max: 1, holder: "items/holder", mates: [["run_2", "items/two"]], ...(off === "config" ? { config: null } : {}) });
      try {
        if (off === "gate") w.s.answers["/cli/ci/gate"] = () => ({ on: false, name: null });
        const steps: string[] = [];
        const r = await w.s.land(w.head, { ...fast, runStep: async (cmd) => { steps.push(cmd); return { code: 0, output: "" }; } });
        expect(r.code).toBe(0);
        expect(steps).toEqual([]);
        expect(w.landed()).toEqual(off === "config" ? ["change: items/holder", "run_2: items/two"] : ["change: items/holder"]);
        expect(w.said("quick test")).toBe(false);
      } finally { w.s.done(); }
    }
  }, T);

  test("a config that cannot be read is logged and stops nothing", async () => {
    const w = world({ max: 1, holder: "items/holder", config: `[[test]]\nname = "limit"\n` });
    try {
      expect((await w.s.land(w.head, fast)).code).toBe(0);
      expect(w.said(".codecast/quick-tests.toml test[0].run must be a command: no quick test runs")).toBe(true);
    } finally { w.s.done(); }
  }, T);

  test("the before-merge step runs from the batch's top, with nothing a quick test wrote to a tracked file", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      s.onMain({ "gen.txt": "clean\n", ".codecast/quick-tests.toml": `[[test]]\nname = "writes"\nrun = "echo dirty > gen.txt"\n` });
      const head = s.branch("api/holder.ts", "export {}\n");
      line(s, [mate(s, "run_2", [["api/two.ts", "export {}\n"]]).place]);
      const seen: string[][] = [];
      const r = await s.land(head, { ...fast, runStep: async (cmd, cwd) => {
        if (cmd === "deploy") seen.push([s.git(cwd, "rev-parse", "HEAD"), s.git(cwd, "status", "--porcelain")]);
        else s.write(cwd, "gen.txt", "dirty\n");
        return { code: 0, output: "" };
      } });
      expect(r.code).toBe(0);
      expect(seen).toEqual([[s.originMain(), ""]]);
    } finally { s.done(); }
  }, T);
});

test("this repository's own quick tests parse, and each names a test file that exists", () => {
  const root = resolve(import.meta.dir, "../../../..");
  const read = readQuickTests((cmd, args, cwd) => (args[0] === "show" ? defaultExec("cat", [join(root, QUICK_TESTS_FILE)], root) : defaultExec(cmd, args, cwd)), root, "HEAD");
  expect(read.error).toBeUndefined();
  expect(read.tests.map((t) => t.name)).toEqual(["max lines", "convex entry closure", "fast refresh boundaries", "record hold", "mobile guards", "counted limits", "cast startup size",
    "generated api", "email and name guards", "priority cards", "doc references", "ci workflow"]);
  for (const t of read.tests) for (const file of /^bun test ((?: ?\.\/\S+)+)$/.exec(t.run)![1].split(" ")) expect(existsSync(join(root, file)), file).toBe(true);
});
