// `cast flow edit` (pipeline.md PL5): each typed edit writes the one line that says it, over the shipped change.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyFlowEdit, planFlowEdit, planStationSet, type FlowEditRequest } from "./flowEdit.js";
import { isolateCodecastDirEachTest } from "./test-helpers/codecastDir.js";
isolateCodecastDirEachTest("cast-flow-edit-");
import { graphHash, parseWorkflowFile } from "./workflow/parser.js";

const tmp: string[] = [];
afterEach(() => { for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const repo = (files: Record<string, string> = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flowedit-"));
  tmp.push(root);
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); }
  return root;
};
const edit = (root: string, req: FlowEditRequest, flow = "change") => { const plan = planFlowEdit(root, flow, req); applyFlowEdit(plan); return plan; };
const flowFile = (root: string) => fs.readFileSync(path.join(root, ".codecast/flows/change.cast"), "utf8");

describe("cast flow edit change", () => {
  test("on codecast's own flow a station added before Land runs in every round", () => {
    const own = path.resolve(import.meta.dir, "../../../.codecast/flows");
    const files = () => Object.fromEntries(["change.cast", ...fs.readdirSync(path.join(own, "change")).map((f) => `change/${f}`)].map((f) => [`.codecast/flows/${f}`, fs.readFileSync(path.join(own, f), "utf8")]));
    const root = repo(files());
    edit(root, { op: "add", station: "lint", before: "land", run: "bun run lint", fix: "direct_ci_red" });
    const g = parseWorkflowFile(path.join(root, ".codecast/flows/change.cast"));
    const on = (id: string) => g.edges.filter((e) => e.from === id && !/failure/.test(e.condition ?? "")).map((e) => e.to);
    // Every round, the first and each after a fix, passes Lint on its way to Land.
    expect([on("direct_review").includes("lint"), on("direct_ci_red"), on("fixed_ci"), on("lint")]).toEqual([true, ["fixed_ci"], ["direct_ci_red", "lint"], ["land"]]);
  });

  test("add creates the project's flow over the library's, one line, and prints the edit object", () => {
    const root = repo();
    const plan = edit(root, { op: "add", station: "lint", after: "pr", run: "bun run lint" });
    expect(plan.created).toBe(true);
    expect(flowFile(root)).toContain(`graph [extends="change"]\n  lint [after="pr", label="Lint", shape=parallelogram, script="bun run lint"]\n}`);
    expect(plan.words).toEqual(["+ Lint after PR; a failure goes to Fix findings"]);
    expect(plan.path).toBe("PR → Lint → CI and review → Verdicts → Merge → Merged → Deploy");
    const { graph, variant, ...rest } = plan.edit;
    expect(rest).toEqual({ flow: "change", file: ".codecast/flows/change.cast", graph_hash: graphHash(parseWorkflowFile(path.join(root, ".codecast/flows/change.cast"))), base: "change", changes: [{ op: "add", station: "lint", label: "Lint", after: "pr", who: "command", by: "command", fix: "brief" }] });
    // The card draws the flow as it validated: the new station is in it, and no command's text is.
    expect(graph!.nodes.find((n) => n.id === "lint")).toMatchObject({ label: "Lint", type: "command" });
    expect(graph!.edges.some((e) => e.from === "lint")).toBe(true);
    expect(JSON.stringify(graph)).not.toContain("bun run lint");
    expect(variant).toEqual([{ op: "add", station: "lint", label: "Lint", after: "pr", fix: "brief" }]);
    expect(plan.diff).toContain("+++ b/.codecast/flows/change.cast");
  });

  test("the same edit twice writes nothing; a changed one rewrites its line", () => {
    const root = repo();
    edit(root, { op: "add", station: "lint", after: "pr", run: "bun run lint" });
    expect(planFlowEdit(root, "change", { op: "add", station: "lint", after: "pr", run: "bun run lint" }).changed).toBe(false);
    edit(root, { op: "run", station: "lint", cmd: "bun run lint --changed" });
    expect(flowFile(root)).toContain(`script="bun run lint --changed"`);
    expect(flowFile(root).match(/lint \[/g)?.length).toBe(1);
  });

  test("guide writes the text beside the flow and names it; undo takes the line and the file away", () => {
    const root = repo();
    const plan = edit(root, { op: "guide", station: "Review", text: "Also check X." });
    expect(plan.words).toEqual(["~ Review: guidance added"]);
    expect(flowFile(root)).toContain(`review [guide="@change/review.guide.md"]`);
    expect(fs.readFileSync(path.join(root, ".codecast/flows/change/review.guide.md"), "utf8")).toBe("Also check X.\n");
    expect(parseWorkflowFile(path.join(root, ".codecast/flows/change.cast")).nodes.get("review")!.prompt).toEndWith("\n\nAlso check X.");
    const undo = edit(root, { op: "undo", station: "review" });
    expect(undo.words).toEqual(["Review: back to the base"]);
    // Back to saying nothing, the file this tool made goes with its directory, so the library's flow runs again.
    expect(undo.removed).toBe(true);
    expect(fs.existsSync(path.join(root, ".codecast"))).toBe(false);
    expect(planFlowEdit(root, "change", { op: "undo", station: "review" }).changed).toBe(false);
  });

  test("skip and when read as what they do; skipping a station the project added takes it out", () => {
    const root = repo();
    edit(root, { op: "prompt", station: "decide__present", text: "Ask about X." });
    expect(edit(root, { op: "skip", station: "decide" }).words).toEqual(["Decide skipped"]);
    expect(flowFile(root)).toContain(`decide [skip=true]`);
    expect(flowFile(root)).not.toContain("prompt=");
    edit(root, { op: "add", station: "e2e", after: "pr", run: "bun e2e", label: "E2E" });
    expect(edit(root, { op: "when", station: "e2e", paths: "landing/**, backend/src/routes/**" }).words).toEqual(["E2E runs when landing/**, backend/src/routes/**"]);
    expect(flowFile(root)).toContain(`when="landing/**, backend/src/routes/**"`);
    expect(edit(root, { op: "when", station: "e2e", paths: "always" }).words).toEqual(["E2E always runs"]);
    expect(flowFile(root)).not.toContain("when=");
    expect(edit(root, { op: "skip", station: "e2e" }).words).toEqual(["- E2E"]);
    expect(flowFile(root)).not.toContain("e2e");
  });

  test("a prompt and guidance on one station live in separate files, so neither overwrites the other", () => {
    const root = repo();
    edit(root, { op: "prompt", station: "review", text: "Review it fully." });
    edit(root, { op: "guide", station: "review", text: "Also check migrations." });
    expect(flowFile(root)).toContain(`review [prompt="@change/review.md", guide="@change/review.guide.md"]`);
    expect(parseWorkflowFile(path.join(root, ".codecast/flows/change.cast")).nodes.get("review")!.prompt).toBe("Review it fully.\n\nAlso check migrations.");
  });

  test("words: a skipped station undone reads by its name, a replaced command says what it replaced", () => {
    const root = repo();
    edit(root, { op: "skip", station: "decide" });
    expect(edit(root, { op: "undo", station: "decide" }).words).toEqual(["Decide: back to the base"]);
    expect(edit(root, { op: "run", station: "deploy", cmd: "echo deployed" }).words).toEqual(["~ Deploy: runs a new command, replacing cast flow await-deploy"]);
    expect(() => planFlowEdit(root, "change", { op: "guide", station: "decide", text: "x" })).toThrow('Decide is a person\'s question, not an agent\'s prompt: change the question with cast flow edit change prompt decide "<text>"');
    const ends = repo({
      "line/flow.cast": `digraph flow {\n  graph [kind="line", takes="task,branch"]\n  start [shape=Mdiamond]\n  pr [shape=parallelogram, script="true"]\n  exit [shape=Msquare]\n  nopr [shape=Msquare, stop="no pr"]\n  start -> pr\n  pr -> exit [condition="outcome = success"]\n  pr -> nopr\n}\n`,
      ".codecast/flows/flow.cast": `digraph flow { graph [extends="../../line/flow.cast"] }\n`,
    });
    expect(edit(ends, { op: "add", station: "lint", after: "pr", run: "true" }, "flow").words).toEqual(["+ Lint after pr; a failure ends the run"]);
  });

  test("comments and the rest of a hand-written file stay; a repo flow that extends a file gets the line", () => {
    const root = repo({
      "line/change.cast": `digraph change {\n  graph [kind="line"]\n  start [shape=Mdiamond]\n  check [shape=parallelogram, script="true"]\n  exit [shape=Msquare]\n  fix [prompt="Fix it."]\n  start -> check -> exit\n  check -> fix [condition="outcome = failure"]\n  fix -> check\n}\n`,
      ".codecast/flows/change.cast": `// Acme's flow\ndigraph change { graph [extends="../../line/change.cast"] }\n`,
    });
    const plan = edit(root, { op: "add", station: "lint", after: "check", run: "bun lint" });
    expect(flowFile(root)).toBe(`// Acme's flow\ndigraph change { graph [extends="../../line/change.cast"]\n  lint [after="check", label="Lint", shape=parallelogram, script="bun lint"]\n}\n`);
    expect(plan.edit.base).toBe("../../line/change.cast");
    const g = parseWorkflowFile(path.join(root, ".codecast/flows/change.cast"));
    expect(g.edges.filter((e) => e.from === "lint")).toEqual([
      { from: "lint", to: "exit", condition: "outcome = success" },
      { from: "lint", to: "fix", condition: "outcome = failure", label: "lint failed" },
    ]);
  });

  test("a wrong edit is refused with what to write instead, and nothing is written", () => {
    const root = repo();
    const bad = (req: FlowEditRequest) => () => planFlowEdit(root, "change", req);
    // The direct path's stations (a repository that lands straight on main) are named apart from the pull request path's.
    expect(bad({ op: "add", station: "lint", after: "chek", run: "x" })).toThrow('change has no station "chek"; its stations: pr, checks, ci, review, joined, verdicts, merge, landed, deploy, moved, wait_main, ci_card, ci_conflict, brief, fix_conflict, retest, onto_main, decide; on the path straight to main: direct_check, direct_review, direct_fix, land, direct_revise, direct_deploy, direct_conflict, direct_ci_red');
    expect(bad({ op: "add", station: "lint", after: "pr" })).toThrow('say what lint does with one of --run "<command>", --agent "<prompt|@file>" or --person "<question>"');
    expect(bad({ op: "add", station: "review", after: "pr", run: "x" })).toThrow("change already has a station review");
    expect(bad({ op: "run", station: "review", cmd: "x" })).toThrow('Review is an agent, not a command: change what it reads with cast flow edit change prompt review "<text>"');
    expect(bad({ op: "guide", station: "deploy", text: "x" })).toThrow("no station of deploy reads a prompt");
    expect(bad({ op: "skip", station: "review" })).toThrow("review is a branch of the checks fan-out");
    expect(() => planFlowEdit(root, "nope", { op: "skip", station: "x" })).toThrow("there is no flow nope to extend");
    expect(fs.existsSync(path.join(root, ".codecast"))).toBe(false);
    const whole = repo({ ".codecast/flows/change.cast": `digraph change { start [shape=Mdiamond] exit [shape=Msquare] start -> exit }` });
    expect(() => planFlowEdit(whole, "change", { op: "skip", station: "x" })).toThrow("is a whole flow, not a variant of one");
  });

  test("the edit object draws without the graph's text: a skipped station says where it stood and who did it", () => {
    const root = repo();
    edit(root, { op: "guide", station: "review", text: "Also check the migrations" });
    const plan = edit(root, { op: "skip", station: "decide" });
    expect(plan.edit.changes).toEqual([{ op: "skip", station: "decide", after: "verdicts", who: "person", label: "Decide", by: "command" }]);
    // The fence's graph is what drawing reads: no prompt, script or shape travels in the transcript.
    const nodes = plan.edit.graph!.nodes;
    expect(nodes.some((n) => n.id === "decide")).toBe(false);
    expect(nodes.every((n) => !("prompt" in n) && !("script" in n) && !("shape" in n) && !("segment_label" in n))).toBe(true);
    // The file's other edits ride along, without their text.
    expect(plan.edit.variant).toContainEqual({ op: "guide", station: "review" });
  });
});

describe("cast flow edit <path.cast> set", () => {
  const LAND = `digraph land {
  start [shape=Mdiamond]
  // the one reviewer
  review [label="Review", backend=session, agent=claude, reviewer=true, timeout=5400,
    prompt="Review it."]
  ship [shape=parallelogram, script="true"]
  exit [shape=Msquare]
  start -> review -> ship -> exit
}
`;
  const at = (src = LAND) => { const root = repo({ "lines/land.cast": src }); return { root, file: path.join(root, "lines/land.cast") }; };

  test("writes the one setting on the station and changes nothing else", () => {
    const { root, file } = at();
    const plan = planStationSet(root, file, "review", "one_brief=true");
    applyFlowEdit(plan);
    const now = fs.readFileSync(file, "utf8");
    expect(now).toBe(LAND.replace(`prompt="Review it."]`, `prompt="Review it.", one_brief=true]`));
    expect(parseWorkflowFile(file).nodes.get("review")!.one_brief).toBe(true);
    expect(plan.diff).toContain("+++ b/lines/land.cast");
    expect(planStationSet(root, file, "review", "one_brief=true").changed).toBe(false);
    applyFlowEdit(planStationSet(root, file, "review", "one_brief=false"));
    expect(parseWorkflowFile(file).nodes.get("review")!.one_brief).toBe(false);
  });

  test("refuses any other setting, station or place, and a graph that would not run", () => {
    const { root, file } = at();
    const set = (station: string, setting: string, f = file) => () => planStationSet(root, f, station, setting);
    expect(set("review", "reviewer=false")).toThrow("is not a setting this writes");
    expect(set("review", "one_brief=maybe")).toThrow("is not a setting this writes");
    expect(set("nope", "one_brief=true")).toThrow('declares no station "nope"');
    expect(set("ship", "one_brief=true")).toThrow("starts no session");
    expect(set("review", "one_brief=true", path.join(root, "..", "x.cast"))).toThrow("outside this checkout");
    expect(set("review", "one_brief=true", path.join(root, "x.cast"))).toThrow("no graph at x.cast");
    // A gate writes to its asker after the brief, so that station cannot take one_brief.
    const gated = at(LAND.replace("  exit [", `  gate [shape=hexagon, prompt="Ship?", asker="review"]\n  exit [`).replace("-> ship ->", "-> gate -> ship ->"));
    expect(() => planStationSet(gated.root, gated.file, "review", "one_brief=true")).toThrow("the flow would not run");
    expect(fs.readFileSync(gated.file, "utf8")).not.toContain("one_brief");
  });

  test("refuses a graph reached through a link, and leaves the link and its target alone", () => {
    const { root, file } = at();
    const away = at();
    fs.symlinkSync(path.dirname(away.file), path.join(root, "away"));
    fs.symlinkSync(file, path.join(root, "lines/alias.cast"));
    expect(() => planStationSet(root, path.join(root, "away/land.cast"), "review", "one_brief=true")).toThrow("reached through a link");
    expect(() => planStationSet(root, path.join(root, "lines/alias.cast"), "review", "one_brief=true")).toThrow("reached through a link");
    expect(fs.lstatSync(path.join(root, "lines/alias.cast")).isSymbolicLink()).toBe(true);
    expect([file, away.file].map((f) => fs.readFileSync(f, "utf8"))).toEqual([LAND, LAND]);
  });

  test("keeps a comment beside the value, and refuses a setting written twice", () => {
    const withAttr = (attr: string) => LAND.replace("timeout=5400,", `timeout=5400, ${attr},`);
    const noted = at(withAttr("one_brief=false/*foo*/"));
    applyFlowEdit(planStationSet(noted.root, noted.file, "review", "one_brief=true"));
    expect(fs.readFileSync(noted.file, "utf8")).toBe(withAttr("one_brief=true/*foo*/"));
    for (const attr of ["one_brief=false, one_brief=false", "one_brief=true, one_brief=false"]) {
      const twice = at(withAttr(attr));
      expect(() => planStationSet(twice.root, twice.file, "review", "one_brief=true")).toThrow("more than once");
    }
  });
});
