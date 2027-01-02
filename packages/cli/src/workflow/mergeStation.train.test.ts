import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { T, setup } from "./mergeStation.testkit";
import { defaultExec, type Exec } from "../lineMerge";
import { FAILED_AGAIN } from "@codecast/shared/contracts/ciFailures";
import { carryCommits, withRunTrailer } from "./landBatch";
import { askEarly, earlyBranch, earlyRun } from "./earlyCi";
import { MATE_HOLDER, RUN, fast, holderClone, mate, onOrigin, subjects, type Setup } from "./mergeStation.batch.testkit";

// CI on a `cast ship land` while it waits in line (mergeStation.ts ownCi), on top of the landings ahead of it (trainCi.ts):
// what its note says meanwhile, whose a red is, and when its turn lands on that pass with no CI run of its own.

delete process.env.task_id;

const inLine = { held: false, holder: "the landing of 0123456789 (run run_0) on host-2", since: Date.now(), expires_at: Date.now() + 600_000, position: 2 };
const held = () => ({ held: true, expires_at: Date.now() + 600_000 });

describe("cast ship land tested while it waits in line", () => {
  /** The line and a pool for a landing whose own CI runs while it waits: `ask` answers each take, `verdict` CI on it. */
  const whileInLine = (s: Setup, ask: (takes: number, body: any) => unknown, verdict: (sha: string) => "running" | "success" | "failure", waiting: Array<{ holder: string; note?: string }> = []) => {
    const seen: Array<{ op: string; ci?: string }> = [], asked: string[] = [], casts: string[][] = [];
    let takes = 0;
    s.answers["/cli/ci/gate"] = () => ({ on: true, name: "acme-ci" });
    s.answers["/cli/repo-lease/history"] = () => ({ repository: "o/r", holder: null, waiting, grants: [] });
    const request = (sha: string) => { const v = verdict(sha); return v === "running" ? { status: "in_progress", conclusion: null } : { status: "completed", conclusion: v }; };
    s.answers["/cli/ci/request"] = (b) => { asked.push(b.sha); return request(b.sha); };
    s.answers["/cli/ci/show"] = (b) => {
      const r = request(b.sha);
      return asked.includes(b.sha) ? { requests: [{ run_kind: "landing", ...r }], runs: r.status === "completed" ? [{ kind: "runner", run_kind: "landing", name: "acme-ci", status: "completed", conclusion: r.conclusion, started_at: 1, jobs: r.conclusion === "failure" ? [{ name: "test-cli", conclusion: "failure", failing: [{ file: "a.test.ts", test: "adds", excerpt: "expected 2" }] }] : [] }] : [] } : {};
    };
    s.answers["/cli/repo-lease"] = (body) => {
      seen.push({ op: body.op, ...(body.note && body.op === "take" ? { ci: JSON.parse(body.note).ci ?? "answered" } : {}) });
      if (body.op === "park") return { parked: true, until: Date.now() + 600_000 };
      return body.op === "take" ? ask(++takes, body) : body.op === "release" ? { released: true } : held();
    };
    const exec: Exec = (cmd, a, cwd, env) => { if (cmd === "cast") { casts.push(a); return { status: 0, stdout: "", stderr: "" }; } return defaultExec(cmd, a, cwd, env); };
    return { seen, asked, casts, args: { ...fast, exec, landingCi: { sleep: () => Bun.sleep(5) } } };
  };

  test("CI runs on the change while it waits: the note says so until it passes, and then a holder may stack it", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      let done = false;
      const w = whileInLine(s, (n) => { if (n === 3) done = true; return n < 4 || w.seen.at(-1)!.ci === "running" ? inLine : held(); }, (sha) => (sha !== head || done ? "success" : "running"));
      const r = await s.land(head, w.args);
      expect(r.code).toBe(0);
      expect(w.asked[0]).toBe(head);
      const cis = w.seen.filter((x) => x.op === "take" && x.ci).map((x) => x.ci);
      expect(cis[0]).toBe("running");
      expect(cis.at(-1)).toBe("answered");
    } finally { s.done(); }
  }, T);

  test("CI red on the change while it waits: exit 7 with its brief on the task, its place parked, nothing landed", async () => {
    const s = setup();
    process.env.task_id = "ct-1";
    try {
      const head = s.branch("feature.txt", "new\n"), main = s.originMain();
      const w = whileInLine(s, () => inLine, () => "failure");
      const r = await s.land(head, w.args);
      expect(r.code).toBe(7);
      expect(r.line).toContain("adds");
      expect(w.seen.at(-1)!.op).toBe("park");
      expect(w.casts.filter((c) => c.includes("blocker")).length).toBe(1);
      expect(s.originMain()).toBe(main);
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
      expect(s.git(s.work, "ls-remote", "origin", "refs/heads/land-check/*")).toBe("");
    } finally { delete process.env.task_id; s.done(); }
  }, T);

  test("its turn comes while CI still runs on it: a change CI passed goes first, and it lands once CI answered", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const waiting = [{ holder: MATE_HOLDER("0".repeat(40), "run_2"), note: JSON.stringify({ v: 1, run: "run_2", branch: "land/run_2", sha: "0".repeat(40) }) }];
      let done = false;
      const w = whileInLine(s, (n) => (n === 1 ? inLine : held()), (sha) => (sha !== head || done ? "success" : "running"), waiting);
      // CI answers while the turn is parked, after a few looks at who waits.
      let looks = 0;
      const history = s.answers["/cli/repo-lease/history"]!;
      s.answers["/cli/repo-lease/history"] = (b) => { if (++looks === 4) done = true; return history(b); };
      const r = await s.land(head, w.args);
      expect(r.code).toBe(0);
      expect(w.seen.map((x) => x.op).slice(0, 4)).toEqual(["take", "take", "park", "take"]);
      expect(w.seen.filter((x) => x.op === "park").length).toBe(1);
    } finally { s.done(); }
  }, T);

  test("stopped while its turn is parked, or out of time in line: its place is kept for the next visit, and no land-check branch stays", async () => {
    for (const how of ["signal", "time"]) {
      const s = setup();
      try {
        const head = s.branch("feature.txt", "new\n"), signals = new EventEmitter();
        const waiting = [{ holder: MATE_HOLDER("0".repeat(40), "run_2"), note: JSON.stringify({ v: 1, run: "run_2", branch: "land/run_2", sha: "0".repeat(40) }) }];
        const w = whileInLine(s, (n) => (n === 1 ? inLine : held()), () => "running", waiting);
        let parked = 0, code = 0;
        const park = s.answers["/cli/repo-lease"]!;
        s.answers["/cli/repo-lease"] = (b) => { if (b.op === "park") { parked++; if (how === "signal") setTimeout(() => signals.emit("SIGTERM"), 30); } return park(b); };
        const r = await s.land(head, { ...w.args, signals, exit: (c) => { code = c; }, leaseLineMs: how === "time" ? 3000 : 60_000 });
        if (how === "time") expect(r.code).toBe(4);
        else await pollUntil(() => code === 143, "the station to exit", { ms: 10_000 });
        expect(parked).toBe(1);
        expect(readFileSync(join(s.runDir, "merge-lease-token"), "utf-8").trim()).not.toBe("");
        expect(s.git(s.work, "ls-remote", "origin", "refs/heads/land-check/*")).toBe("");
      } finally { s.done(); }
    }
  }, T);

  test("its turn comes while CI still runs on it and nobody CI passed waits: it goes on, and the landing's own run judges it", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const w = whileInLine(s, (n) => (n === 1 ? inLine : held()), (sha) => (sha === head ? "running" : "success"));
      const r = await s.land(head, w.args);
      expect(r.code).toBe(0);
      expect(w.seen.some((x) => x.op === "park")).toBe(false);
      expect(s.git(s.work, "ls-remote", "origin", "refs/heads/land-check/*")).toBe("");
    } finally { s.done(); }
  }, T);

  // A landing tested on top of what is ahead of it (trainCi.ts): a holder landing its own change, asked to CI from land/run_h.
  const holderTests = (s: Setup, batched = false) => {
    const h = mate(s, "run_h", [["holder.txt", "the holder's\n"]]);
    const dir = holderClone(s);
    s.git(dir, "fetch", "-q", "origin", "refs/heads/land/run_h");
    s.git(dir, "checkout", "-q", "--detach", "FETCH_HEAD");
    let top = withRunTrailer(defaultExec, dir, "run_h");
    const b = batched ? mate(s, "run_b", [["batched.txt", "in the holder's batch\n"]]) : null;
    if (b) {
      s.git(dir, "fetch", "-q", "origin", "refs/heads/land/run_b");
      s.git(dir, "cherry-pick", "FETCH_HEAD");
      top = withRunTrailer(defaultExec, dir, "run_b");
    }
    if ("failed" in top) throw new Error(top.failed);
    const { sha } = top;
    s.git(dir, "push", "-q", "--force", "origin", `${sha}:refs/heads/land/run_h`);
    return { note: h.place, top: sha, batched: b ? [b.place] : [], land: () => { s.git(dir, "push", "-q", "origin", `${sha}:main`); s.git(dir, "push", "-q", "origin", "--delete", "land/run_h"); } };
  };
  const inTrain = (s: Setup, head: string, ahead: any[], holder: any) => ({ repository: "o/r", holder, waiting: [...ahead, { holder: MATE_HOLDER(head, RUN) }], grants: [] });

  test("tested on top of the holder and the landing ahead, and both land: it lands on that pass, with no second CI run", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n"), h = holderTests(s);
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      const w = whileInLine(s, () => (w.asked.length && w.seen.at(-1)!.ci === "answered" ? held() : inLine), () => "success");
      s.answers["/cli/repo-lease/history"] = () => (s.originMain() === h.top || landed ? { repository: "o/r", holder: null, waiting: [], grants: [] } : inTrain(s, head, [two.place], h.note));
      let landed = false;
      const take = s.answers["/cli/repo-lease"]!;
      s.answers["/cli/repo-lease"] = (body) => {
        const r = take(body);
        if (r.held && body.op === "take" && !landed) {
          landed = true;
          // The holder's batch: its own change, and run_2's carried onto it.
          const dir = holderClone(s);
          s.git(dir, "fetch", "-q", "origin", `${w.asked[0]}`);
          s.git(dir, "push", "-q", "origin", `${w.asked[0]}~1:main`);
        }
        return r;
      };
      const r = await s.land(head, w.args);
      expect(r.code).toBe(0);
      expect(w.asked).toEqual([r.line]);
      s.git(s.work, "fetch", "-q", "origin");
      expect(s.git(s.work, "rev-parse", `${r.line}~2`)).toBe(h.top);
      expect(subjects(s, `${h.top}..${r.line}`)[0]).toBe("run_2: two.txt");
    } finally { s.done(); }
  }, T);

  test("the holder is past CI with a batch that carries a landing still in line: that one is not stacked twice, and the change behind lands on its pass", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n"), h = holderTests(s);
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      const dir = holderClone(s);
      s.git(dir, "fetch", "-q", "origin", h.top, two.sha);
      const batch = carryCommits(defaultExec, dir, h.top, [two.sha], "run_2");
      if (!("tip" in batch)) throw new Error("run_2 could not be carried");
      // CI has answered, so land/run_h is gone, and the before-merge deploy runs.
      s.git(dir, "push", "-q", "origin", `${batch.tip}:refs/heads/land-top/run_h`);
      s.git(dir, "push", "-q", "origin", "--delete", "land/run_h");
      let landed = false, waits = 0;
      const w = whileInLine(s, () => (w.asked.length && w.seen.at(-1)!.ci === "answered" ? held() : inLine), () => "success");
      s.answers["/cli/repo-lease/history"] = () => (landed ? { repository: "o/r", holder: null, waiting: [two.place], grants: [] } : inTrain(s, head, [two.place], h.note));
      const take = s.answers["/cli/repo-lease"]!;
      s.answers["/cli/repo-lease"] = (body) => {
        const r = take(body);
        if (r.held && body.op === "take" && !landed) { landed = true; s.git(dir, "push", "-q", "origin", `${batch.tip}:main`); }
        return r;
      };
      const r = await s.land(head, { ...w.args, landingCi: { sleep: () => { waits++; return Bun.sleep(5); } } });
      expect(r.code).toBe(0);
      expect(w.asked).toEqual([r.line]);
      s.git(s.work, "fetch", "-q", "origin");
      expect(s.git(s.work, "rev-parse", `${r.line}~1`)).toBe(batch.tip);
      expect(s.originMain()).toBe(r.line);
      expect(waits).toBeLessThan(3);
    } finally { s.done(); }
  }, T);

  test("a red on top of others names what it sits on", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n"), h = holderTests(s);
      const w = whileInLine(s, () => inLine, (sha) => (sha === h.top ? "success" : "failure"));
      const show = s.answers["/cli/ci/show"]!;
      s.answers["/cli/ci/show"] = (b) => (b.sha === h.top ? { requests: [{ run_kind: "landing", status: "completed", conclusion: "success" }] } : show(b));
      s.answers["/cli/repo-lease/history"] = () => inTrain(s, head, [], h.note);
      const r = await s.land(head, w.args);
      expect(r.code).toBe(7);
      expect(r.line).toContain(`(${head.slice(0, 10)}) on top of the landings ahead of it in line (${h.top.slice(0, 10)})`);
    } finally { s.done(); }
  }, T);

  /** A landing in line behind a holder CI has not answered on (unless `below` says so), main one commit past where it
   *  started: CI's word on it on top of the holder (`stack`, the first ask) and by itself on main (`own`). */
  const bothWays = async (stack: (w: { asked: string[] }) => "running" | "success" | "failure", own: (w: { asked: string[] }) => "running" | "success" | "failure", below = false) => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n"), moved = holderClone(s);
      s.git(moved, "commit", "-q", "--allow-empty", "-m", "main moved on");
      s.git(moved, "push", "-q", "origin", "HEAD:main");
      const main = s.originMain(), h = holderTests(s);
      const w: ReturnType<typeof whileInLine> = whileInLine(s, () => (w.seen.at(-1)!.ci === "answered" ? held() : inLine), (sha) => (sha === h.top ? (below ? "success" : "running") : sha === w.asked[0] ? stack(w) : own(w)));
      const show = s.answers["/cli/ci/show"]!;
      s.answers["/cli/ci/show"] = (b) => (b.sha === h.top && below ? { requests: [{ run_kind: "landing", status: "completed", conclusion: "success" }] } : show(b));
      s.answers["/cli/repo-lease/history"] = () => inTrain(s, head, [], h.note);
      const r = await s.land(head, w.args);
      expect(w.asked).not.toContain(head);
      expect(s.git(s.work, "ls-remote", "origin", "refs/heads/land-check/*")).toBe("");
      return { ...r, asked: w.asked, stackOn: s.git(s.work, "rev-parse", `${w.asked[0]}~1`), onMain: r.code === 0 && s.git(s.work, "rev-parse", `${s.originMain()}~1`) === main, top: h.top };
    } finally { s.done(); }
  };

  test("on top of a landing CI has not passed it is tested by itself at the same time: that pass lands it while the other run still goes", async () => {
    const r = await bothWays(() => "running", () => "success");
    expect(r.code).toBe(0);
    expect(r.stackOn).toBe(r.top);
    expect(r.asked.slice(1)).toEqual([r.line]);
    expect(r.onMain).toBe(true);
  }, T);

  test("red on top of a landing CI has not passed: its pass by itself lands it; on top of one CI passed, the red is its own", async () => {
    const other = await bothWays(() => "failure", () => "success");
    expect(other.code).toBe(0);
    expect(other.asked.slice(1)).toEqual([other.line]);
    const its = await bothWays(() => "failure", () => "success", true);
    expect(its.code).toBe(7);
    expect(its.asked.length).toBe(1);
  }, T);

  for (const [name, twice, after] of [["already: no run on top is asked", true, 0], ["while its run on top waits: that run is given up", true, 3], ["with no test that failed twice: both runs go on", false, 0]] as const)
    test(`CI finds the landing it sits on red, ${name}, and its pass by itself lands it`, async () => {
      const found = { requests: [{ run_kind: "landing", lane: "linux", status: "completed", conclusion: "failure" }],
        runs: [{ kind: "runner", run_kind: "landing", name: "codecast-ci", status: "completed", conclusion: "failure", started_at: 1, jobs: [{ name: "t", counts: true, conclusion: "failure", failing: [], ...(twice ? { note: `${FAILED_AGAIN}src/a.test.ts > breaks` } : {}) }] }] };
      const s = setup();
      try {
        const head = s.branch("feature.txt", "new\n"), h = holderTests(s), main = s.originMain();
        let looks = 0;
        const ended: any[] = [];
        s.answers["/cli/ci/request/end"] = (b) => { ended.push([b.sha, b.run_id]); return { ended: true }; };
        const onTop = (sha: string) => s.git(s.work, "rev-parse", `${sha}~1`) === h.top, stacks = () => w.asked.filter(onTop);
        const gone = () => !s.git(s.work, "ls-remote", "origin", "refs/heads/land-check/*").split("\n").some((l) => stacks().includes(l.split(/\s/)[0]!));
        // By itself it passes only once the run on top is off origin, so a run still waited for would hold it up.
        const w: ReturnType<typeof whileInLine> = whileInLine(s, () => (w.seen.at(-1)!.ci === "answered" ? held() : inLine), (sha) => (onTop(sha) || (twice && !gone()) ? "running" : "success"));
        const show = s.answers["/cli/ci/show"]!;
        s.answers["/cli/ci/show"] = (b) => (b.sha === h.top ? (looks++ >= after ? found : {}) : show(b));
        s.answers["/cli/repo-lease/history"] = () => inTrain(s, head, [], h.note);
        const r = await s.land(head, w.args);
        expect(r.code).toBe(0);
        expect(s.git(s.work, "rev-parse", `${r.line}~1`)).toBe(main);
        expect(stacks().length).toBe(twice && after === 0 ? 0 : 1);
        // The pool is told, so a machine already running it stops.
        expect(ended).toEqual(twice && after ? [[stacks()[0], RUN]] : []);
      } finally { s.done(); }
    }, T);

  test("red by itself: it is the change's own once the run on top of the others is red too, and none when that one passes", async () => {
    let looks = 0;
    const late = (verdict: "success" | "failure") => () => (++looks > 12 ? verdict : "running");
    const red = await bothWays(late("failure"), () => "failure");
    expect(red.code).toBe(7);
    looks = 0;
    const passes = await bothWays(late("success"), (w) => (w.asked.length < 3 ? "failure" : "success"));
    expect(passes.code).toBe(0);
  }, T);

  test("its turn comes while CI still runs on the very tree it would land: it keeps its turn and waits for that run", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      let shows = 0;
      const w = whileInLine(s, () => (w.asked.length ? held() : inLine), () => (++shows > 12 ? "success" : "running"));
      s.answers["/cli/repo-lease/history"] = () => (w.seen.length > 1 && w.asked.length ? { waiting: [two.place], holder: null } : inTrain(s, head, [], null));
      const r = await s.land(head, w.args);
      expect(r.code).toBe(0);
      expect(new Set(w.asked)).toEqual(new Set([r.line]));
      expect(w.seen.some((x) => x.op === "park")).toBe(false);
    } finally { s.done(); }
  }, T);

  // CI asked for as the review starts (earlyCi.ts), before the change reaches Land.
  const early = async (s: Setup, w: ReturnType<typeof whileInLine>, head: string) => {
    await askEarly({ repository: "o/r", runId: RUN, exec: w.args.exec, at: s.work, into: "main", head, post: async (p, b) => s.answers[p]!(b) });
    return onOrigin(s, `refs/heads/${earlyBranch(RUN)}`).split(/\s/)[0];
  };
  const mainMoves = (s: Setup) => { const dir = holderClone(s); s.git(dir, "commit", "-q", "--allow-empty", "-m", "main moved on"); s.git(dir, "push", "-q", "origin", "HEAD:main"); };

  test("asked beside the review and passed, main where it was: it lands on that pass with no other run", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n"), w = whileInLine(s, () => held(), () => "success");
      const tip = await early(s, w, head);
      const r = await s.land(head, w.args);
      expect([r.code, r.line]).toEqual([0, tip]);
      expect(w.asked).toEqual([tip]);
      expect(onOrigin(s, `refs/heads/${earlyBranch(RUN)}`)).toBe("");
    } finally { s.done(); }
  }, T);

  test("a quick test red before the review: the brief is the answer, and CI is not asked", async () => {
    const s = setup();
    try {
      s.onMain({ "size.test.ts": `import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("no feature", () => expect(existsSync("feature.txt")).toBe(false));\n`, ".codecast/quick-tests.toml": `[[test]]\nname = "size"\nrun = "bun test ./size.test.ts"\n` });
      const ask = (head: string, w: ReturnType<typeof whileInLine>) => askEarly({ repository: "o/r", runId: RUN, exec: w.args.exec, at: s.work, into: "main", head, post: async (p, b) => s.answers[p]!(b) });
      const head = s.branch("feature.txt", "new\n"), w = whileInLine(s, () => held(), () => "success");
      const red = await ask(head, w);
      expect(red.red).toBe(true);
      expect(red.line).toContain("no feature");
      expect([w.asked, onOrigin(s, `refs/heads/${earlyBranch(RUN)}`)]).toEqual([[], ""]);
      s.git(s.work, "checkout", "-q", "change");
      s.git(s.work, "mv", "feature.txt", "other.txt");
      s.git(s.work, "commit", "-qm", "under the limit");
      expect((await ask(s.git(s.work, "rev-parse", "HEAD"), w)).red).toBeUndefined();
      expect(w.asked).toHaveLength(1);
    } finally { s.done(); }
  }, T);

  /** Tested by itself on main while nobody held the lease; then a fixed change takes the turn ahead of it, with another answered landing behind (chg-234, 2027-01-02). */
  const overtaken = async (s: Setup, verdict: (sha: string, held: boolean) => "running" | "success", later: any[] = [], batched = false, redHolder = false) => {
    const head = s.branch("feature.txt", "new\n"), h = holderTests(s, batched), three = mate(s, "run_3", [["three.txt", "three\n"]]);
    let turn = false, atTurn = 0;
    const w = whileInLine(s, () => {
      if (!turn && w.asked.length > 1) { turn = true; atTurn = w.asked.length; h.land(); }
      return turn ? held() : inLine;
    }, (sha) => verdict(sha, turn));
    const tip = await early(s, w, head), show = s.answers["/cli/ci/show"]!;
    let looks = 0;
    if (redHolder) s.answers["/cli/ci/show"] = (b) => {
      if (b.sha !== h.top) return show(b);
      if (++looks > 3) turn = true;
      return { requests: [{ run_kind: "landing", status: "completed", conclusion: "failure" }], runs: [{ kind: "runner", run_kind: "landing", name: "acme-ci", status: "completed", conclusion: "failure", started_at: 1, jobs: [{ name: "t", conclusion: "failure", failing: [], note: `${FAILED_AGAIN}src/a.test.ts > breaks` }] }] };
    };
    s.answers["/cli/repo-lease/history"] = () => {
      if (turn) return { holder: null, waiting: [three.place, ...later], grants: [] };
      if (!w.seen.some((x) => x.ci === "answered")) return inTrain(s, head, [], null);
      const back = { holder: MATE_HOLDER(h.top, "run_f"), note: JSON.stringify({ v: 1, run: "run_f", branch: "land/run_f", sha: h.top, ci: "running" }) };
      return { holder: h.note, waiting: [...h.batched, back, { holder: MATE_HOLDER(head, RUN) }, three.place], grants: [] };
    };
    const r = await s.land(head, w.args);
    s.git(s.work, "fetch", "-q", "origin");
    return { r, tip, asked: w.asked, atTurn, landed: subjects(s, `${h.top}..origin/main`) };
  };

  test("overtaken by a fixed change after CI passed it: the batch of its turn is tested while that one lands, and both tested changes land with no CI run in the turn", async () => {
    const s = setup();
    try {
      const o = await overtaken(s, () => "success");
      expect(o.r.code).toBe(0);
      expect(o.landed).toEqual(["change: feature.txt", "run_3: three.txt"]);
      expect(o.asked).toEqual([o.tip, s.originMain()]);
      expect(o.atTurn).toBe(2);
      expect(onOrigin(s, `refs/heads/land-next/${RUN}`)).toBe("");
    } finally { s.done(); }
  }, T);

  test("CI found the holder's commit red: no batch is tested on top of it", async () => {
    const s = setup();
    try {
      const o = await overtaken(s, () => "success", [], false, true);
      expect(o.r.code).toBe(0);
      expect(o.atTurn).toBe(0);
      expect(o.asked.filter((sha) => s.git(s.work, "log", "--format=%s", sha).includes("holder"))).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("an answered landing ahead of it that the holder lands in its own batch does not keep it from asking", async () => {
    const s = setup();
    try {
      const o = await overtaken(s, () => "success", [], true);
      expect(o.r.code).toBe(0);
      expect(o.landed).toEqual(["change: feature.txt", "run_3: three.txt"]);
      expect(o.asked).toEqual([o.tip, s.originMain()]);
    } finally { s.done(); }
  }, T);

  test("its turn comes while that batch's run still goes: it joins the run, and a landing tested since waits for the next", async () => {
    const s = setup();
    try {
      let looks = 0;
      const four = mate(s, "run_4", [["four.txt", "four\n"]]);
      const first: string[] = [];
      const o = await overtaken(s, (sha, turn) => { if (!first.includes(sha)) first.push(sha); return sha === first[0] || (turn && ++looks > 12) ? "success" : "running"; }, [four.place]);
      expect(o.r.code).toBe(0);
      expect(o.landed).toEqual(["change: feature.txt", "run_3: three.txt"]);
      expect(new Set(o.asked)).toEqual(new Set([o.tip, s.originMain()]));
    } finally { s.done(); }
  }, T);

  /** The change's commit written again with only its commit time new, as the change flow's rebase does. */
  const newTime = (s: Setup, head: string) => {
    s.git(s.work, "checkout", "-q", "change");
    expect(defaultExec("git", ["commit", "-q", "--amend", "--no-edit"], s.work, { GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" }).status).toBe(0);
    const rebased = s.git(s.work, "rev-parse", "HEAD");
    expect(rebased).not.toBe(head);
    s.git(s.work, "push", "-q", "--force", "origin", "change");
    s.git(s.work, "checkout", "-q", "main");
    return rebased;
  };

  test("asked beside the review, rebased since with only its commit time new: it lands on that run, still going, with no other", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      let landing = false, shows = 0;
      const w = whileInLine(s, () => { landing = true; return held(); }, () => (landing && ++shows > 6 ? "success" : "running"));
      const tip = await early(s, w, head);
      const rebased = newTime(s, head);
      const r = await s.land(rebased, w.args);
      expect([r.code, r.line]).toEqual([0, tip]);
      expect(new Set(w.asked)).toEqual(new Set([tip]));
    } finally { s.done(); }
  }, T);

  for (const [what, ahead] of [["nobody ahead", true], ["who is ahead not known", false]] as const) {
    test(`asked beside the review and green, rebased since and waiting in line with ${what}: no second run is asked that could turn it back`, async () => {
      const s = setup();
      try {
        const head = s.branch("feature.txt", "new\n");
        let tip = "", takes = 0;
        const w: ReturnType<typeof whileInLine> = whileInLine(s, () => (++takes > 3 && w.seen.at(-1)!.ci === "answered" ? held() : inLine), (sha) => (sha === tip ? "success" : "failure"));
        tip = await early(s, w, head);
        const rebased = newTime(s, head);
        if (ahead) s.answers["/cli/repo-lease/history"] = () => inTrain(s, rebased, [], null);
        const r = await s.land(rebased, w.args);
        expect([r.code, r.line]).toEqual([0, tip]);
        expect(new Set(w.asked)).toEqual(new Set([tip]));
      } finally { s.done(); }
    }, T);
  }

  test("asked beside the review, its message changed since: the commit that lands is its own, with a run of its own", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n"), w = whileInLine(s, () => held(), () => "success");
      const tip = await early(s, w, head);
      s.git(s.work, "checkout", "-q", "change");
      s.git(s.work, "commit", "-q", "--amend", "-m", "a better message");
      const reworded = s.git(s.work, "rev-parse", "HEAD");
      s.git(s.work, "push", "-q", "--force", "origin", "change");
      s.git(s.work, "checkout", "-q", "main");
      const r = await s.land(reworded, w.args);
      expect(r.code).toBe(0);
      expect(r.line).not.toBe(tip);
      expect(s.git(s.work, "log", "-1", "--format=%s", s.originMain())).toBe("a better message");
    } finally { s.done(); }
  }, T);

  test("asked beside the review and passed, main moved on and a landing ahead: a holder may stack it at once, with no run by itself", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      let tip = "";
      const w: ReturnType<typeof whileInLine> = whileInLine(s, () => (w.seen.at(-1)!.ci === "answered" ? held() : inLine), (sha) => (sha === tip || s.originMain() === s.git(s.work, "rev-parse", `${sha}~1`) ? "success" : "running"));
      tip = await early(s, w, head);
      mainMoves(s);
      const h = holderTests(s);
      s.answers["/cli/repo-lease/history"] = () => inTrain(s, head, [], h.note);
      const r = await s.land(head, w.args);
      expect(r.code).toBe(0);
      expect(w.asked[0]).toBe(tip);
      expect(s.git(s.work, "rev-parse", `${w.asked[1]}~1`)).toBe(h.top);
      // The third is its turn's own, on the main it lands on.
      expect(w.asked.slice(2)).toEqual([r.line]);
    } finally { s.done(); }
  }, T);

  test("asked beside the review and red: it goes back before it takes a place in line, once", async () => {
    const s = setup();
    process.env.task_id = "ct-1";
    try {
      const head = s.branch("feature.txt", "new\n"), w = whileInLine(s, () => inLine, () => "failure");
      const tip = await early(s, w, head);
      mainMoves(s);
      const r = await s.land(head, w.args);
      expect(r.code).toBe(7);
      expect(r.line).toContain(tip.slice(0, 10));
      expect(w.seen.some((x) => x.op === "take")).toBe(false);
      expect(w.casts.filter((c) => c.includes("blocker")).length).toBe(1);
      expect(onOrigin(s, `refs/heads/${earlyBranch(RUN)}`)).toBe("");
    } finally { delete process.env.task_id; s.done(); }
  }, T);

  test("asked beside the review and red, but landed in a batch since: it reads as landed, with no blocker on it", async () => {
    const s = setup();
    process.env.task_id = "ct-1";
    try {
      const head = s.branch("feature.txt", "new\n"), w = whileInLine(s, () => inLine, () => "failure");
      await early(s, w, head);
      mainMoves(s);
      const dir = holderClone(s);
      s.git(dir, "fetch", "-q", "origin", "change");
      const batch = carryCommits(defaultExec, dir, s.originMain(), [head], RUN);
      if (!("tip" in batch)) throw new Error("the change could not be carried");
      s.git(dir, "push", "-q", "origin", `${batch.tip}:main`);
      const r = await s.land(head, w.args);
      expect([r.code, r.line]).toEqual([0, batch.tip]);
      expect(w.casts.filter((c) => c.includes("blocker"))).toEqual([]);
    } finally { delete process.env.task_id; s.done(); }
  }, T);

  test("fixed since it was asked: the answer is about other code, and is not used", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n"), w = whileInLine(s, () => held(), (sha) => (sha === old ? "failure" : "success"));
      let old = "";
      old = await early(s, w, head);
      const where = { runId: RUN, exec: defaultExec, at: s.work, into: "main" };
      expect(earlyRun({ ...where, head })?.tip).toBe(old);
      s.git(s.work, "checkout", "-q", "change");
      const fixed = s.commit("feature.txt", "fixed\n", "fix");
      s.git(s.work, "push", "-q", "origin", "change");
      s.git(s.work, "checkout", "-q", "main");
      expect(earlyRun({ ...where, head: fixed })).toBeNull();
      expect((await s.land(fixed, w.args)).code).toBe(0);
    } finally { s.done(); }
  }, T);
});
