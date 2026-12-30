import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUN, fast, line, mate, subjects, type Setup } from "./mergeStation.batch.testkit";
import { T, setup } from "./mergeStation.testkit";

// A step that reaches production ahead of the merge runs only for changes that may still land (changes.md CH10, rules 8
// and 9): each run is asked before it, the marks hold a Drop off until the push, and every way out takes them back.

const DROPPED = "chg-1 was dropped";
/** A server with one mark per run, as askLandingCore keeps them. `no` says why a run may not land now. */
function server(s: Setup, no: (run: string, asks: number) => string | null = () => null) {
  const marks = new Map<string, number>();
  let clock = 0, asks = 0;
  s.answers["/cli/workflow-runs/ask-landing"] = (b) => {
    const standing = marks.get(b.run_id);
    if (!b.going) { if (standing === b.mark) marks.delete(b.run_id); return { refused: null }; }
    const refused = no(b.run_id, ++asks);
    if (refused) return { refused };
    marks.set(b.run_id, ++clock);
    return { refused: null, ...(standing === undefined || standing === b.mark ? { mark: clock } : {}) };
  };
  return marks;
}
/** A backend step that writes down the commit it deploys; what it deployed, in order. */
function backend(s: Setup, then = "") {
  const log = join(s.root, "deployed");
  s.profile(`git rev-parse HEAD >> ${log}${then}`);
  return () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : []);
}

describe("cast flow merge asks before it touches production", () => {
  test("a change dropped before its landing never runs its deploy step, landing directly or by its pull request", async () => {
    for (const how of ["direct", "pull request"]) {
      const s = setup();
      try {
        const deployed = backend(s);
        const main = s.originMain();
        const head = s.branch("api/route.ts", "export {}\n");
        s.ci(head);
        server(s, () => DROPPED);
        expect(await (how === "direct" ? s.land(head) : s.run())).toEqual({ code: 2, line: `${DROPPED}, so nothing of it lands` });
        expect([how, deployed(), s.originMain(), s.merged()]).toEqual([how, [], main, false]);
      } finally { s.done(); }
    }
  }, T);

  test("a batch member that may not land is taken out before the step, so its code is in no commit that was deployed", async () => {
    const s = setup();
    try {
      const deployed = backend(s);
      const head = s.branch("api/one.ts", "export const one = 1\n");
      const two = mate(s, "run_2", [["api/two.ts", "export const two = 2\n"]]);
      const three = mate(s, "run_3", [["api/three.ts", "export const three = 3\n"]]);
      line(s, [two.place, three.place]);
      const marks = server(s, (run) => (run === "run_2" ? "its change may not land now" : null));
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(deployed()).toEqual([s.originMain()]);
      expect(subjects(s, `${r.line}..${s.originMain()}`)).toEqual(["run_3: api/three.ts"]);
      expect(s.logged).toContain("run run_2 stays out of the batch: its change may not land now");
      // What landed stays marked until each run's own station ends.
      expect([...marks.keys()].sort()).toEqual([RUN, "run_3"]);
    } finally { s.done(); }
  }, T);

  test("the marks stand while the step runs, and a step that fails or a no straight before the push takes every one back", async () => {
    for (const how of ["step fails", "late no"]) {
      const s = setup();
      try {
        const deployed = backend(s, how === "step fails" ? "; exit 4" : "");
        const main = s.originMain();
        const head = s.branch("api/one.ts", "export const one = 1\n");
        const two = mate(s, "run_2", [["two.txt", "two\n"]]);
        line(s, [two.place]);
        // The two runs are asked before the step; the third question is this run's own before the push.
        const marks = server(s, (_, asks) => (how === "late no" && asks === 3 ? DROPPED : null));
        const during: string[][] = [];
        const runStep = async (run: string, cwd: string) => { during.push([...marks.keys()].sort()); const r = Bun.spawnSync(["bash", "-c", run], { cwd }); return { code: r.exitCode, output: "" }; };
        const r = await s.land(head, { ...fast, runStep });
        expect([r.code, s.originMain()]).toEqual([2, main]);
        expect(during[0]).toEqual([RUN, "run_2"]);
        expect([how, [...marks.keys()]]).toEqual([how, []]);
        // One that had gone out goes out again from main.
        expect(deployed().length).toBe(how === "late no" ? 2 : 1);
        if (how === "late no") expect(deployed()[1]).toBe(main);
      } finally { s.done(); }
    }
  }, T);

  test("another round takes the marks back before it asks again", async () => {
    const s = setup();
    try {
      backend(s);
      const head = s.branch("api/one.ts", "export const one = 1\n");
      const marks = server(s);
      let moved = false;
      const r = await s.land(head, { runStep: async () => { if (!moved) { moved = true; s.advanceMain("api/theirs.ts", "theirs\n"); } return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      const asks = s.posts.filter((p) => p.path === "/cli/workflow-runs/ask-landing").map((p) => p.body);
      expect(asks.map((b) => b.going)).toEqual([true, false, true, true]);
      // The question before the push names the mark it renews.
      expect(asks[3].mark).toBeNumber();
      expect([...marks.keys()]).toEqual([RUN]);
    } finally { s.done(); }
  }, T);
});
