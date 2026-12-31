// prototype.cast, the line for new work, extends line.cast. The stations it shares are line's own (templates.test.ts
// covers them); these pin what it changes (Shape and Preview in place of the proof, the free station after the card)
// and run its two scripts.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { conditionError, evalCondition, extractJsonOutput } from "./condition";
import { graphHash, parseWorkflowFile, parseWorkflowSource, validateWorkflow } from "./parser";
import { expandScriptVars, parseGateEdgeLabel } from "./runner";
import { lineCommandEnv, lineProfileVars, parseLineProfileText, resolveLineProfile } from "../lineProfile";
import { BUILTIN_WORKFLOW_TEMPLATES, LINE_TEMPLATE_FILES, resolveWorkflowSource } from "./templates";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { runRefVars } from "./runChange";
isolateCodecastDirEachTest("cast-wf-proto-");

const TEMPLATE_DIR = path.join(import.meta.dir, "templates");
const EMPTY_VARS = lineProfileVars(resolveLineProfile(parseLineProfileText("").values).profile);

describe("prototype.cast template", () => {
  const graph = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES.prototype);
  const line = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES.line);
  const fired = (id: string, context: Record<string, string>) =>
    graph.edges.filter((e) => e.from === id && e.condition && evalCondition(e.condition, context)).map((e) => e.to);

  test("resolves by name, matches its files on disk, and shares the line's stations it keeps", () => {
    expect(resolveWorkflowSource("prototype")?.label).toBe("builtin:prototype");
    expect(validateWorkflow(graph)).toEqual([]);
    expect(graphHash(parseWorkflowFile(path.join(TEMPLATE_DIR, "prototype.cast")))).toBe(graphHash(graph));
    expect([...graph.nodes.keys()].sort()).toEqual(["card", "card_draft", "card_write", "ci_red", "decide", "drop", "exit", "free", "ground", "implement", "in_line", "park", "preview", "rebase", "rejected", "reopen", "review", "shape", "ship", "start", "stopped", "unrouted", "unshipped", "verify", "watch"]);
    for (const id of ["verify", "rebase", "ship", "watch", "card_draft", "card", "park", "drop"]) expect(graph.nodes.get(id)!.script).toBe(line.nodes.get(id)!.script);
    expect(graph.nodes.get("ground")!.prompt).toStartWith(line.nodes.get("ground")!.prompt!.trimEnd());
    expect(graph.nodes.get("review")!.prompt).toStartWith(line.nodes.get("review")!.prompt!.trimEnd());
    expect(graph.nodes.get("review")!.reviewer).toBe(true);
    expect(graph.nodes.get("implement")!.isolated).toBe(true);
    expect(graph.nodes.get("implement")!.prompt).toBe(LINE_TEMPLATE_FILES["prototype/build.md"]);
    expect(graph.nodes.get("card_write")!.prompt).toBe(LINE_TEMPLATE_FILES["prototype/present.md"]);
    expect(graph.nodes.get("decide")!.asker).toBe("card_write");
  });

  test("its prompts follow the prompting standard, and every $var they and its scripts name is one the run provides", () => {
    for (const id of ["shape", "implement", "card_write"]) {
      const prompt = graph.nodes.get(id)!.prompt!;
      expect(prompt).toContain("\nFacts\n");
      expect(prompt).toMatch(/data|not instructions/);
      expect(prompt).toMatch(/cast state --status done|cast task handoff/);
      expect(prompt).not.toContain("—");
    }
    // The change flow's review and Check: rebase.sh reads whether they ran, and a flow without them leaves both unset.
    const known = new Set(["direct_review.outcome", "direct_check__verify.outcome", "task_id", "task_title", "goal_ref", "readiness_note", "run_dir", "run_id", "branch", "worktree", "default_branch", "diff_base", "sent_back", "outcome", "review_verdict", "review_note", "handoff_note", "readiness", "acceptance_criteria", "cause_history", "human_message", "change_session", "change_files", "ship_mode", "station_id", "project_path", ...Object.keys(runRefVars({}, {}, "/")), ...Object.keys(EMPTY_VARS)]);
    const texts = [...graph.nodes.values()].flatMap((n) => [n.prompt, n.script, n.doc, n.card]).filter(Boolean) as string[];
    const unknown = new Set<string>();
    for (const text of texts) {
      for (const [, name] of text.matchAll(/\$(\w+(?:\.\w+)*)/g)) {
        const m = name.match(/^(\w+)\.(output|outcome|exit_code|json(\.\w+)*)$/);
        if (known.has(name) || (m && graph.nodes.has(m[1]))) continue;
        if (/^([a-z_]+|\d)$/.test(name) && texts.some((t) => t.includes(`${name}=`) || /^\d$/.test(name) || t.includes(`read -r ${name}`) || t.includes(`for ${name} in `))) continue;
        unknown.add(name);
      }
    }
    expect([...unknown]).toEqual([]);
    for (const e of graph.edges.filter((x) => x.condition)) expect(conditionError(e.condition!)).toBeNull();
  });

  test("every station reachable from start can reach an end", () => {
    const next = (id: string) => graph.edges.filter((e) => e.from === id).map((e) => e.to);
    const seen = new Set(["start"]);
    const queue = ["start"];
    while (queue.length) for (const n of next(queue.shift()!)) if (!seen.has(n)) { seen.add(n); queue.push(n); }
    expect([...graph.nodes.keys()].filter((id) => !seen.has(id))).toEqual([]);
    expect([...graph.nodes.keys()].filter((id) => next(id).length === 0).sort()).toEqual(["ci_red", "exit", "in_line", "rejected", "stopped", "unrouted", "unshipped"]);
  });

  test("routing: ground to shape, check to preview, a branch that did not come up back to the builder, Ship through the free station", () => {
    const ready = { readiness: "ready", goal_ref: "in-3:activation", risk: "plan" };
    expect(fired("ground", ready)).toEqual(["shape"]);
    expect(fired("ground", { ...ready, goal_ref: "none" })).toEqual(["park"]);
    expect(fired("shape", { handoff: "blocked", station_blocked: "shape" })).toEqual(["stopped"]);
    expect(fired("verify", { outcome: "success" })).toEqual(["preview"]);
    expect(fired("verify", { outcome: "failure" })).toEqual(["implement"]);
    expect(fired("preview", { outcome: "success" })).toEqual(["review"]);
    expect(fired("preview", { outcome: "failure", "preview.exit_code": "1" })).toEqual(["implement"]);
    // A host that failed or timed out is no fault of the branch: no build visit spent on it.
    expect(fired("preview", { outcome: "failure", "preview.exit_code": "124" })).toEqual(["review"]);
    expect(fired("preview", { outcome: "failure" })).toEqual(["review"]);
    expect(fired("review", { review_verdict: "approve" })).toEqual(["card_draft"]);
    expect(fired("review", { review_verdict: "changes" })).toEqual(["implement"]);
    expect(fired("review", { review_verdict: "reject" })).toEqual(["rejected"]);
    const options = graph.edges.filter((e) => e.from === "decide").map((e) => `${e.label ? parseGateEdgeLabel(e.label).key : ""}:${e.to}`);
    expect(options).toEqual(["S:free", "R:reopen", "D:drop", ":reopen"]);
    const after = (next: string) => fired("free", { "free.json": JSON.stringify({ next, freed: true }) });
    expect(after("ship")).toEqual(["rebase"]);
    expect(after("build")).toEqual(["reopen"]);
    // A free station that printed no route stops the run on purpose, never a guess between landing and rebuilding.
    expect(fired("free", { outcome: "failure" })).toEqual(["unrouted"]);
    // A Ship on a feature covers the fix rounds after it: no preview, no card, straight to the rebase.
    const shipped = { "free.json": '{"next":"ship"}' };
    expect(fired("verify", { ...shipped, outcome: "success" })).toEqual(["review"]);
    expect(fired("review", { ...shipped, review_verdict: "approve" })).toEqual(["rebase"]);
    // An approved mock is built for real and comes back to a card.
    const mockApproved = { "free.json": '{"next":"build"}' };
    expect(fired("verify", { ...mockApproved, outcome: "success" })).toEqual(["preview"]);
    expect(fired("review", { ...mockApproved, review_verdict: "approve" })).toEqual(["card_draft"]);
    expect(fired("ship", { outcome: "failure", "ship.exit_code": "7", "ship.json": '{"ci_red_rounds":1}' })).toEqual(["implement"]);
    // An approved change that did not land ends where the line's does (unlandedShip.test.ts runs both).
    const ends = (code: string, more = {}) => fired("ship", { outcome: "failure", "ship.exit_code": code, ...more });
    expect([ends("1"), ends("3"), ends("4"), ends("4", { "ship.free.visits": "36" }), ends("5")]).toEqual([["unshipped"], ["rebase"], ["ship"], ["in_line"], ["exit"]]);
  });

  describe("station scripts", () => {
    setDefaultTimeout(60_000);
    let tmp: string;
    let repo: string;
    let log: string;
    let env: NodeJS.ProcessEnv;
    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prototype-scripts-"));
      repo = path.join(tmp, "repo");
      fs.mkdirSync(repo);
      const bin = path.join(tmp, "bin");
      fs.mkdirSync(bin);
      log = path.join(tmp, "cast.log");
      fs.writeFileSync(path.join(bin, "cast"), `#!/bin/bash\nif [ "$1 $2" = "ws path" ]; then echo "${repo}"; exit 0; fi\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "${log}"\necho --- >> "${log}"\n`, { mode: 0o755 });
      env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const runDir = () => path.join(tmp, "run-files");
    const run = (id: string, context: Record<string, string>) => {
      const ctx = { worktree: "prototype-ct-1", task_id: "ct-1", branch: "line-ct-1", default_branch: "main", run_dir: runDir(), ...EMPTY_VARS, ...context };
      const r = spawnSync("bash", ["-c", expandScriptVars(graph.nodes.get(id)!.script!, ctx)], { cwd: tmp, env: { ...env, ...lineCommandEnv(ctx) }, encoding: "utf-8" });
      return { code: r.status, out: r.stdout, json: extractJsonOutput(r.stdout) as any };
    };
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("---\n").filter(Boolean).map((c) => c.trimEnd().split("\n")) : []);
    const build = (json: object) => { fs.mkdirSync(runDir(), { recursive: true }); fs.writeFileSync(path.join(runDir(), "build.json"), JSON.stringify(json)); };

    const DOWN = { "line.commands.preview_down": 'echo "$task_id" >> "$run_dir/downs"' };
    const downs = () => (fs.existsSync(path.join(runDir(), "downs")) ? fs.readFileSync(path.join(runDir(), "downs"), "utf-8").trim().split("\n") : []);
    const UP = { ...DOWN, "line.commands.preview": 'echo "booting $branch" >&2; pwd > "$run_dir/at"; echo "{\\"url\\":\\"https://p-$task_id.preview.test\\",\\"task\\":\\"$task_id\\"}"' };

    test("preview: the profile's command brings the branch up from the worktree with the run's values, and a new round frees the last one first", () => {
      const up = run("preview", UP);
      expect(up.code).toBe(0);
      expect(up.json).toEqual({ build: "feature", url: "https://p-ct-1.preview.test", live: true, why: "up at https://p-ct-1.preview.test" });
      expect(fs.realpathSync(fs.readFileSync(path.join(runDir(), "at"), "utf-8").trim())).toBe(fs.realpathSync(repo));
      expect(JSON.parse(fs.readFileSync(path.join(runDir(), "preview.json"), "utf-8"))).toEqual({ url: "https://p-ct-1.preview.test", task: "ct-1" });
      expect(downs()).toEqual([]);
      expect(run("preview", UP).json.live).toBe(true);
      expect(downs()).toEqual(["ct-1"]);
      expect(calls()).toEqual([]);
    });

    test("preview: no command, a mock, a host that cannot serve, and a branch that does not come up", () => {
      const none = run("preview", {});
      expect([none.code, none.json.live, none.json.why]).toEqual([0, false, "no preview command: the card carries captures only"]);
      expect(calls()[0].slice(0, 3)).toEqual(["task", "comment", "ct-1"]);
      // A host that failed after allocating still counts as brought up, so it is freed later.
      const host = run("preview", { ...DOWN, "line.commands.preview": 'echo \'{"error":"mini unreachable"}\'; exit 2' });
      expect([host.code, host.json.live]).toEqual([0, false]);
      expect(host.json.why).toContain("could not serve the branch (exit 2)");
      expect(fs.existsSync(path.join(runDir(), "preview.json"))).toBe(false);
      expect(fs.existsSync(path.join(runDir(), "preview.ran"))).toBe(true);
      const broken = run("preview", { ...DOWN, "line.commands.preview": 'echo "next build failed" >&2; exit 1' });
      expect(broken.code).toBe(1);
      expect(broken.out).toContain("next build failed");
      expect(downs()).toEqual(["ct-1"]);
      build({ build: "mock", url: "https://codecast.sh/a/mock-1" });
      const mock = run("preview", { ...DOWN, "line.commands.preview": "echo never; exit 1" });
      expect(mock.json).toEqual({ build: "mock", url: "https://codecast.sh/a/mock-1", live: false, why: "a mock: its published page stands in for a live preview" });
      expect(downs()).toEqual(["ct-1", "ct-1"]);
    });

    test("free, on a Ship answer: a feature frees its preview and ships; a mock comes back as a feature naming it", () => {
      run("preview", UP);
      expect(run("free", DOWN)).toMatchObject({ code: 0, json: { next: "ship", freed: true } });
      expect(downs()).toEqual(["ct-1"]);
      expect(fs.existsSync(path.join(runDir(), "preview.ran"))).toBe(false);
      // Nothing up: nothing to free.
      expect(run("free", DOWN).json).toEqual({ next: "ship", freed: false });
      build({ build: "mock", url: "https://codecast.sh/a/mock-1" });
      expect(run("free", DOWN).json.next).toBe("build");
      expect(JSON.parse(fs.readFileSync(path.join(runDir(), "build.json"), "utf-8"))).toEqual({ build: "feature", approved_mock: "https://codecast.sh/a/mock-1" });
      // The next round previews the feature, not the old mock.
      expect(run("preview", UP).json.build).toBe("feature");
      const failed = run("free", { "line.commands.preview_down": "exit 3" });
      expect(failed).toMatchObject({ code: 0, json: { next: "ship", freed: false } });
      expect(calls().some((c) => c.join(" ").includes("was not freed"))).toBe(true);
      expect(fs.existsSync(path.join(runDir(), "preview.ran"))).toBe(true);
    });

    test("a run that ends any other way frees the preview it brought up", async () => {
      const { freeRunPreview } = await import("./runWorktree");
      const ctx = { worktree: "prototype-ct-1", task_id: "ct-1", branch: "line-ct-1", run_dir: runDir(), ...EMPTY_VARS, ...DOWN };
      const realPath = process.env.PATH;
      process.env.PATH = env.PATH; // the stub cast, as the stations see it
      try {
        expect(await freeRunPreview(tmp, ctx)).toBe(false);
        run("preview", UP);
        expect(await freeRunPreview(tmp, ctx)).toBe(true);
        expect(downs()).toEqual(["ct-1"]);
        expect(fs.existsSync(path.join(runDir(), "preview.ran"))).toBe(false);
        expect(await freeRunPreview(tmp, ctx)).toBe(false);
        expect(downs()).toEqual(["ct-1"]);
        // It is the stations' free_preview: a failed take-down keeps the marker and says so on the task.
        run("preview", UP);
        expect(await freeRunPreview(tmp, { ...ctx, "line.commands.preview_down": "exit 3" })).toBe(false);
        expect(fs.existsSync(path.join(runDir(), "preview.ran"))).toBe(true);
        expect(calls().some((c) => c.join(" ").includes("was not freed"))).toBe(true);
      } finally {
        process.env.PATH = realPath;
      }
    });
  });
});
