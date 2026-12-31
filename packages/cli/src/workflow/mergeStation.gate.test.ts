import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRANCH, T, setup } from "./mergeStation.testkit";
import { GENERATED_FILE } from "./generatedFiles";
import { UNCHECKED_FILE } from "./landSplit";

// The landing gate as Land's switch (ct-112403 step 4, design §2): with `cast ci gate` on, CI on the exact tree that
// lands judges what the station judged by other means before. A direct landing no longer asks a model whether main's
// same-file changes interact, takes a regenerated tree to that CI instead of back to check (exit 3), and skips the
// before-merge steps that deploy nothing (checks such as the typing guard, which CI runs). With the gate off, and on
// every pull request's merge, all of that stays as it was.

delete process.env.task_id;

type Setup = ReturnType<typeof setup>;

/** The gate on, an empty line, and a pool that passes every run; the shas CI was asked about. */
function gateOn(s: Setup) {
  const asks: string[] = [];
  s.answers["/cli/ci/gate"] = () => ({ on: true, name: "acme-ci" });
  s.answers["/cli/repo-lease/history"] = () => ({ repository: "o/r", holder: null, waiting: [], grants: [] });
  s.answers["/cli/ci/request"] = (b) => { asks.push(b.sha); return { status: "completed", conclusion: "success" }; };
  s.answers["/cli/ci/show"] = () => ({ requests: [], runs: [] });
  return asks;
}
const judged = (s: Setup) => s.posts.some((p) => p.path === "/cli/model/call");

/** A world whose gen/out.txt is every src/*.txt, and a change whose rebase onto main conflicts only there. */
function generatedConflict(s: Setup): string {
  s.onMain({ [GENERATED_FILE]: `[[generated]]\npaths = ["gen/*.txt"]\nrun = "cat src/*.txt > gen/out.txt"\n`, "src/a.txt": "a\n", "gen/out.txt": "a\n" });
  s.git(s.work, "checkout", "-q", "-b", BRANCH);
  for (const [f, t] of Object.entries({ "src/b.txt": "b\n", "gen/out.txt": "a\nb\n" })) { s.write(s.work, f, t); s.git(s.work, "add", f); }
  s.git(s.work, "commit", "-q", "-m", "change");
  s.git(s.work, "push", "-q", "origin", BRANCH);
  s.git(s.work, "checkout", "-q", "main");
  const head = s.git(s.work, "rev-parse", BRANCH);
  s.advanceMain("src/c.txt", "c\n");
  s.advanceMain("gen/out.txt", "a\nc\n");
  return head;
}

/** A before-merge check that deploys nothing (the typing guard) beside the Convex deploy, which has a target. */
function checkAndDeploy(s: Setup) {
  s.onMain({
    ".codecast/workspace.toml": `[[ship.deploy]]\nname = "typing-guard"\nwhen = ["web/**"]\nrun = "typing-guard"\nstage = "before_push"\n\n[[ship.deploy]]\nname = "convex"\nwhen = ["api/**"]\nrun = "convex"\nstage = "before_push"\n`,
    ".codecast/deploy.toml": `[[target]]\nname = "backend"\nship = "convex"\nlive = "marker"\npolicy = "release"\n`,
  });
  s.branch("web/composer.ts", "typing\n");
  s.git(s.work, "checkout", "-q", BRANCH);
  s.write(s.work, "api/route.ts", "export {}\n");
  s.git(s.work, "add", "api/route.ts");
  s.git(s.work, "commit", "-q", "-m", "api too");
  s.git(s.work, "push", "-q", "-f", "origin", BRANCH);
  s.git(s.work, "checkout", "-q", "main");
  return s.git(s.work, "rev-parse", BRANCH);
}

describe("cast ship land with the landing gate as the switch", () => {
  test("gate on: main changed the same lines and no model is asked; the change rebases in the station, CI judges the tree and it lands", async () => {
    const s = setup();
    try {
      const asks = gateOn(s);
      const head = s.branch("shared.txt", s.numbered(40, [5, "ours"]));
      s.advanceMain("shared.txt", s.numbered(40, [30, "theirs"]));
      s.answers["/cli/model/call"] = () => ({ ok: true, json: { interact: true, why: "both rename the same helper" } });
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(judged(s)).toBe(false);
      expect(s.originMain()).toBe(r.line);
      expect(asks).toEqual([r.line]);
      expect(s.posts.filter((p) => p.path === "/cli/ci/gate").length).toBe(1);
    } finally { s.done(); }
  }, T);

  test("gate off: the same change is judged as before, and a model that finds an interaction sends it back to check (exit 3)", async () => {
    const s = setup();
    try {
      const head = s.branch("shared.txt", s.numbered(40, [5, "ours"]));
      const before = s.advanceMain("shared.txt", s.numbered(40, [30, "theirs"]));
      s.answers["/cli/model/call"] = () => ({ ok: true, json: { interact: true, why: "both rename the same helper" } });
      const r = await s.land(head);
      expect(r.code).toBe(3);
      expect(judged(s)).toBe(true);
      expect(s.originMain()).toBe(before);
    } finally { s.done(); }
  }, T);

  test("a pull request's merge keeps the judge with the gate on: the gate is not read, and an interaction retests (exit 3)", async () => {
    const s = setup();
    try {
      gateOn(s);
      const head = s.branch("shared.txt", s.numbered(40, [35, "mine"]));
      s.advanceMain("shared.txt", s.numbered(40, [2, "theirs"]));
      s.ci(head);
      s.answers["/cli/model/call"] = () => ({ ok: true, json: { interact: true, why: "line 2 feeds line 35" } });
      const r = await s.run();
      expect(r.code).toBe(3);
      expect(r.line).toContain("line 2 feeds line 35");
      expect(s.posts.some((p) => p.path === "/cli/ci/gate")).toBe(false);
    } finally { s.done(); }
  }, T);

  test("gate on: a conflict only in generated files is regenerated in the station and lands on CI's pass, never sent back to check", async () => {
    const s = setup();
    try {
      const asks = gateOn(s);
      const head = generatedConflict(s);
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(s.git(s.work, "show", `${s.originMain()}:gen/out.txt`)).toBe("a\nb\nc");
      expect(asks).toEqual([s.originMain()]);
      expect(s.logged.some((l) => l.includes("only in generated files (gen/out.txt), regenerated at") && l.endsWith("; the landing CI judges it"))).toBe(true);
    } finally { s.done(); }
  }, T);

  test("gate off: the regenerated tree goes back to check (exit 3), nothing landed", async () => {
    const s = setup();
    try {
      const head = generatedConflict(s);
      const before = s.originMain();
      const r = await s.land(head);
      expect(r.code).toBe(3);
      expect(r.line).toContain("the change goes onto main and is checked again");
      expect(s.originMain()).toBe(before);
    } finally { s.done(); }
  }, T);

  test("gate on: a before-merge step that deploys nothing (the typing guard) is left to CI, and the Convex deploy still goes out, told the commit CI passed", async () => {
    const s = setup();
    try {
      const asks = gateOn(s);
      const head = checkAndDeploy(s);
      const ran: string[] = [];
      let passed: string | undefined, from = "";
      const r = await s.land(head, { runStep: async (cmd, cwd, _log, env) => { ran.push(cmd); passed = env?.CAST_LANDING_CI_SHA; from = s.git(cwd, "rev-parse", "HEAD"); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      expect(ran).toEqual(["convex"]);
      expect(passed).toBe(from);
      expect(asks).toEqual([from]);
    } finally { s.done(); }
  }, T);

  test("gate off: the typing guard runs before the merge, beside the Convex deploy", async () => {
    const s = setup();
    try {
      const head = checkAndDeploy(s);
      const ran: string[] = [];
      const r = await s.land(head, { runStep: async (cmd, _cwd, _log, env) => { ran.push(cmd); expect(env).not.toHaveProperty("CAST_LANDING_CI_SHA"); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      expect(ran).toEqual(["typing-guard", "convex"]);
    } finally { s.done(); }
  }, T);
  /** The Rebase station skipped its check under `repo`'s gate (templates/line/rebase.sh). */
  const leftUnchecked = (s: Setup, repo = "o/r") => writeFileSync(join(s.runDir, UNCHECKED_FILE), `${repo}\n`);

  test("a change the Rebase station left unchecked under the gate, with the gate off now, goes back to be checked (exit 3), nothing landed", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      leftUnchecked(s);
      const r = await s.land(head);
      expect(r.code).toBe(3);
      expect(r.line).toContain("did not check this change because o/r's landing gate was on, and the gate is off now");
      expect(s.originMain()).toBe(main);
    } finally { s.done(); }
  }, T);

  test("a change left unchecked under the gate, with the gate still on, lands on CI's pass", async () => {
    const s = setup();
    try {
      const asks = gateOn(s);
      const head = s.branch("feature.txt", "new\n");
      leftUnchecked(s);
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(asks).toEqual([r.line]);
    } finally { s.done(); }
  }, T);

  test("a change left unchecked under another repository's gate, or one Land reads no repository for, is refused rather than sent round again", async () => {
    for (const [mark, repository] of [["x/y", "o/r"], ["o/r", null]] as const) {
      const s = setup();
      try {
        const main = s.main();
        const head = s.branch("feature.txt", "new\n");
        leftUnchecked(s, mark);
        const r = await s.land(head, { repository });
        expect(r.code).toBe(2);
        expect(r.line).toContain(`left this change unchecked under ${mark}'s landing gate, but Land reads ${repository ? `${repository}'s gate` : "no repository here"}`);
        expect(s.originMain()).toBe(main);
      } finally { s.done(); }
    }
  }, T);

  test("an empty mark, left where nothing judged the change and no machine could check it: refused with the gate off, landed on CI's pass with it on", async () => {
    for (const on of [false, true]) {
      const s = setup();
      try {
        if (on) gateOn(s);
        const main = s.main();
        const head = s.branch("feature.txt", "new\n");
        leftUnchecked(s, "");
        const r = await s.land(head);
        expect(r.code).toBe(on ? 0 : 2);
        if (!on) expect([r.line.includes("nothing has judged this change"), s.originMain()]).toEqual([true, main]);
      } finally { s.done(); }
    }
  }, T);

  test("the gate coming on during a round that read it off: the round goes again, and CI judges the tree before it lands", async () => {
    const s = setup();
    try {
      const asks = gateOn(s);
      let reads = 0;
      s.answers["/cli/ci/gate"] = () => (++reads === 1 ? { on: false, name: null } : { on: true, name: "acme-ci" });
      const head = s.branch("feature.txt", "new\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(asks).toEqual([r.line]);
      expect(s.logged).toContain("o/r's landing gate came on during this round; onto main again, for CI to judge");
    } finally { s.done(); }
  }, T);
});
