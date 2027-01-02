// line.cast (docs/architecture/the-line.md L1, the-line-end-to-end.md LE1 to
// LE12) ships inside the binary and resolves by name. These tests parse it,
// check its stations, edges, gates and node prompts, and run its station
// scripts against a scratch repo. The offline run through the runner's session
// path lives in templates.offline.test.ts.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { proofSummary } from "@codecast/shared/contracts/changeCard";
import { conditionError, evalCondition, extractJsonOutput } from "./condition";
import { graphHash, parseWorkflowFile, parseWorkflowSource, validateWorkflow } from "./parser";
import { expandPromptVars, expandScriptVars, gatePayload, lineRunDir, parseGateEdgeLabel, runWorkflow } from "./runner";
import { lineCommandEnv, lineProfileVars, parseLineProfileText, resolveLineProfile } from "../lineProfile";
import { BUILTIN_WORKFLOW_TEMPLATES, LINE_TEMPLATE_FILES, inlineTemplateFiles, resolveWorkflowSource, withTemplateIncludes } from "./templates";
import { JUDGE_REVIEW_GRAPH } from "@codecast/shared/contracts/judgeReview";
import type { WorkflowGraph } from "./types";
import { codecastPath } from "../codecastDir.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { ACME_PROFILE } from "../test-helpers/acmeLineProfile";
import { runRefVars } from "./runChange";
isolateCodecastDirEachTest("cast-wf-state-");

const TEMPLATE_DIR = path.join(import.meta.dir, "templates");
const AGENT_NODES = ["ground", "plan", "analyze", "prove", "prove_line", "implement", "implement_line", "review", "card_write"];
const from = (graph: WorkflowGraph, id: string) => graph.edges.filter((e) => e.from === id).map((e) => `${e.to}:${e.condition ?? ""}`);

// Acme's profile and a repo with none: the template must run on both.
const profileVars = (toml: string) => lineProfileVars(resolveLineProfile(parseLineProfileText(toml).values).profile);
const ACME_VARS = profileVars(ACME_PROFILE);
const EMPTY_VARS = profileVars("");

describe("line.cast template", () => {
  const graph = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES.line);

  test("resolves by bare name, with .cast, and never for a path", () => {
    expect(resolveWorkflowSource("line")?.label).toBe("builtin:line");
    expect(resolveWorkflowSource("line.cast")?.source).toBe(BUILTIN_WORKFLOW_TEMPLATES.line);
    expect(resolveWorkflowSource("./nope/line.cast")).toBeNull();
    expect(resolveWorkflowSource("feature")?.label).toBe("builtin:feature");
  });

  test("parses and validates with every station of LE1 to LE12", () => {
    expect(graph.name).toBe("line");
    expect(validateWorkflow(graph)).toEqual([]);
    expect([...graph.nodes.keys()]).toEqual([
      "start", "exit", "stopped", "rejected", "ci_red", "unshipped", "in_line", "ground", "park", "plan", "analyze", "prove", "prove_line", "red", "dissolve",
      "unproven", "implement", "implement_line", "verify", "green", "eval", "unscored", "review", "card_draft", "card_write", "card",
      "decide", "reopen", "drop", "rebase", "ship", "watch",
    ]);
    // A ship command may wait on CI for half an hour: the station parks, holding no machine slot.
    expect(graph.nodes.get("ship")?.parks).toBe(true);
    expect(graph.nodes.get("ship")?.timeout).toBeGreaterThanOrEqual(3600);
    expect(graph.nodes.get("verify")?.type).toBe("command");
    expect(graph.nodes.get("verify")?.script).toContain("bash -c $line.commands.check");
    expect(graph.nodes.get("card_write")?.type).toBe("prompt");
  });

  test("the builtin inlines every line/ file, and reads the same as the template run from disk", () => {
    expect([...graph.nodes.values()].filter((n) => n.prompt?.startsWith("@") || n.script?.startsWith("@")).map((n) => n.id)).toEqual([]);
    const onDisk = parseWorkflowFile(path.join(TEMPLATE_DIR, "line.cast"));
    expect(graphHash(onDisk)).toBe(graphHash(graph));
    for (const [ref, text] of Object.entries(LINE_TEMPLATE_FILES)) {
      expect(fs.readFileSync(path.join(TEMPLATE_DIR, ref), "utf-8")).toBe(text);
    }
    // Every file under line/, change/, personal/, judge/, intent/, climb/ and prototype/ is shipped, and every shipped file is used.
    for (const dir of ["line", "change", "personal", "judge", "intent", "climb", "prototype", "decide"]) {
      expect(fs.readdirSync(path.join(TEMPLATE_DIR, dir)).sort()).toEqual(Object.keys(LINE_TEMPLATE_FILES).filter((r) => r.startsWith(`${dir}/`)).map((r) => r.slice(dir.length + 1)).sort());
    }
    // The line's own files, the diagnosis graph it runs beside its causes (LL11), the change flows' briefs (flows.md FL4)
    // the blind judge's and the intent read's prompts, read as each segment run alone writes them, and the climb's stations (FL10).
    const shipped = [graph, ...[JUDGE_REVIEW_GRAPH, "change", "personal", "judge", "intent", "climb", "prototype", "decide"].map((t) => parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES[t]))];
    // A variant's guide is appended to the station it inherits, so a guide file is used where its words end the prompt.
    const guides = shipped.flatMap((g) => [...g.nodes.values()].map((n) => n.prompt ?? ""));
    const used = new Set(shipped.flatMap((g) => [...g.nodes.values()].flatMap((n) => [n.prompt, n.script])));
    for (const [ref, text] of Object.entries(LINE_TEMPLATE_FILES)) if (guides.some((p) => p.trimEnd().endsWith(text.trimEnd()))) used.add(text);
    // The decide segment's presenter reads its `why` param, filled with the default when the segment runs alone.
    const present = LINE_TEMPLATE_FILES["decide/present.md"];
    if (guides.some((p) => p.trimEnd() === present.replace(/\$why\b/g, "$review_question").trimEnd())) used.add(present);
    // A partial (change/direct_return.md) is used where a used file takes it in with `@include`.
    const included = new Set(Object.entries(LINE_TEMPLATE_FILES).flatMap(([ref, text]) => [...text.matchAll(/^@include[ \t]+(\S+)[ \t]*$/gm)].map((m) => path.posix.normalize(path.posix.join(path.posix.dirname(ref), m[1])))));
    for (const [ref, text] of Object.entries(LINE_TEMPLATE_FILES)) expect({ ref, used: used.has(withTemplateIncludes(text, ref, LINE_TEMPLATE_FILES)) || included.has(ref) }).toEqual({ ref, used: true });
  });

  test("inlineTemplateFiles writes a DOT string the parser reads back exactly", () => {
    const text = 'a "quoted" \\path\\ and\nlines\twith a tab';
    const src = inlineTemplateFiles('digraph g { n [prompt="@x/y.md", script="@missing.sh"] }', { "x/y.md": text });
    const n = parseWorkflowSource(src).nodes.get("n")!;
    expect(n.prompt).toBe(text);
    expect(n.script).toBe("@missing.sh");
  });

  test("each agent node is an unattended session whose prompt lives in its own file", () => {
    for (const id of AGENT_NODES) {
      const node = graph.nodes.get(id)!;
      expect(node.backend).toBe("session");
      expect(node.agent).toBe("claude");
      expect(node.prompt).toBe(LINE_TEMPLATE_FILES[`line/${id}.md`]);
    }
    for (const id of ["prove", "prove_line", "implement", "implement_line"]) expect(graph.nodes.get(id)?.isolated).toBe(true);
    expect(graph.nodes.get("implement")?.max_visits).toBe(3);
    expect(graph.nodes.get("implement_line")?.max_visits).toBe(3);
    for (const id of ["ground", "plan", "analyze", "review", "card_write"]) expect(graph.nodes.get(id)?.isolated).toBeUndefined();
  });

  test("node prompts follow the prompting standard: intent first, a facts block, untrusted text named as data", () => {
    for (const id of AGENT_NODES) {
      const prompt = graph.nodes.get(id)!.prompt!;
      // P1: the reader's job comes before any command.
      expect(prompt.indexOf("`")).toBeGreaterThan(prompt.indexOf(". "));
      // P6: facts in a labeled block, and text from others named as data.
      expect(prompt).toContain("\nFacts\n");
      expect(prompt).toMatch(/data|not instructions/);
      // P4: no history.
      expect(prompt).not.toMatch(/no longer|used to|previously/i);
      // A hand that routes the run says how it ends.
      expect(prompt).toMatch(/cast state --status done|cast task handoff|\$verdict_command/);
      expect(prompt).not.toContain("—");
    }
  });

  test("every $var a prompt, script, doc or card names is one the run provides", () => {
    // Context the runner sets (runWorkflow, loadTaskContext, session nodes,
    // gates); <node>.output|json|outcome for nodes in this graph.
    const known = new Set([
      "task_id", "task_title", "task_description", "acceptance_criteria", "task_status", "execution_status",
      "review_verdict", "review_note", "handoff", "handoff_note", "goal_ref", "category", "risk", "readiness", "readiness_note",
      "assignee", "project_path", "default_branch", "run_id", "run_date", "worktree", "branch", "human_message", "goal", "outcome",
      "run_dir", "cause_history", "last_error", "sent_back", "diff_base", ...Object.keys(runRefVars({}, {}, "/")), ...Object.keys(EMPTY_VARS),
      // What the checkout says before the run (startFacts.ts).
      "ship_mode",
      // A change frozen from a session (frozenChangeContext): empty on a run with none.
      "change_session", "change_files",
      // The station running, as the graph names it (runNodeLoop).
      "station_id",
      // The change flow's review and Check: rebase.sh reads whether they ran, and a flow without them leaves both unset.
      "direct_review.outcome", "direct_check__verify.outcome",
    ]);
    const nodeVar = /^(\w+)\.(output|outcome|json(\.\w+)*)$/;
    const texts = [graph.stack!, ...[...graph.nodes.values()].flatMap((n) => [n.prompt, n.script, n.doc, n.card])].filter(Boolean) as string[];
    const unknown = new Set<string>();
    for (const text of texts) {
      for (const [, name] of text.matchAll(/\$(\w+(?:\.\w+)*)/g)) {
        const m = name.match(nodeVar);
        if (known.has(name) || (m && graph.nodes.has(m[1]))) continue;
        // Shell locals and positionals in the station scripts.
        if (/^([a-z]+|\d)$/.test(name) && texts.some((t) => t.includes(`${name}=`) || /^\d$/.test(name) || t.includes(`read -r ${name}`) || t.includes(`for ${name} in `))) continue;
        unknown.add(name);
      }
    }
    expect([...unknown]).toEqual([]);
  });

  test("every edge condition parses with the condition language", () => {
    const conditions = graph.edges.filter((e) => e.condition);
    expect(conditions.length).toBeGreaterThan(20);
    for (const e of conditions) expect(conditionError(e.condition!)).toBeNull();
  });

  test("every station reachable from start can reach exit, and every node is reachable", () => {
    const next = (id: string) => graph.edges.filter((e) => e.from === id).map((e) => e.to);
    const reach = (seed: string, step: (id: string) => string[]) => {
      const seen = new Set([seed]);
      const queue = [seed];
      while (queue.length) for (const n of step(queue.shift()!)) if (!seen.has(n)) { seen.add(n); queue.push(n); }
      return seen;
    };
    const fromStart = reach("start", next);
    expect([...graph.nodes.keys()].filter((id) => !fromStart.has(id))).toEqual([]);
    const toExit = reach("exit", (id) => graph.edges.filter((e) => e.to === id).map((e) => e.from));
    // The exits that end a run on purpose are ends too.
    const stops = ["stopped", "rejected", "ci_red", "unshipped", "in_line"];
    expect([...fromStart].filter((id) => !toExit.has(id)).sort()).toEqual([...stops].sort());
    expect(stops.map((id) => [graph.nodes.get(id)?.type, graph.nodes.get(id)?.stop])).toEqual([
      ["exit", "$handoff_note"],
      ["exit", "The reviewer rejected the change. $review_note"],
      ["exit", "Not merged: CI stayed red after three rounds back to the builder. The last CI brief is the task's latest blocker comment."],
      ["exit", expect.stringContaining("approved but not merged")],
      ["exit", expect.stringContaining("Ship waited its turns in line")],
    ]);
    // Only the exits are dead ends.
    expect([...graph.nodes.keys()].filter((id) => next(id).length === 0)).toEqual(["exit", ...stops]);
  });

  test("one gate, the presenter's, at the end; every other way a run ends asks nobody", () => {
    const gates = [...graph.nodes.values()].filter((n) => n.type === "human");
    expect(gates.map((g) => [g.id, g.asker])).toEqual([["decide", "card_write"]]);
    expect(graph.on_failure).toBe("stop");
    // The plan goes straight on; a planner that pinned blocked ends the run.
    expect(from(graph, "plan")).toEqual(["analyze:", "stopped:handoff = blocked and station_blocked = plan"]);
    const options = (id: string) => graph.edges.filter((e) => e.from === id).map((e) => ({ ...parseGateEdgeLabel(e.label ?? ""), to: e.to, condition: e.condition }));
    for (const gate of gates) {
      // An answer that opens with none of the decide gate's verbs reaches the run as a note (the fallback edge).
      const opts = options(gate.id).filter((o) => !(gate.id === "decide" && o.condition === "outcome = success"));
      expect(opts.every((o) => o.condition === undefined && /^\[[A-Z]\] \w+$/.test(o.label) && !!o.description)).toBe(true);
      expect(new Set(opts.map((o) => o.key)).size).toBe(opts.length);
      expect(gate.prompt).toBeTruthy();
      expect(gate.category).toBeTruthy();
    }
    // Ship goes through the rebase station first: a card waits while the default branch moves.
    expect(options("decide").map((o) => `${o.key ?? ""}:${o.to}`)).toEqual(["S:rebase", "R:reopen", "D:drop", ":reopen"]);
    expect(options("decide").at(-1)?.condition).toBe("outcome = success");
    expect(graph.nodes.get("decide")?.card).toBe("$run_dir/card.json");
    expect(from(graph, "reopen")).toEqual(["implement:category != line", "implement_line:category = line"]);
    expect(from(graph, "drop")).toEqual(["exit:"]);
  });

  test("the decide gate adopts the presenting station's own decision and files no stack of its own (LE11)", () => {
    const payload = gatePayload(graph.nodes.get("decide")!, graph, {
      assignee: "Infra lead", run_date: "2026-10-02", task_title: "Titles copy the opener",
      "card_write.json": JSON.stringify({ question: "Should a session's title say what it worked on?", recommend: "ship", why: "Every title the change wrote named the work.", page: "/r/present/page.html" }),
      "card_write.session_id": "sess-present",
      run_dir: "/nonexistent/cast-line",
    });
    expect("stack" in payload).toBe(false);
    expect(payload.asker_session_id).toBe("sess-present");
    expect(payload.prompt).toBe("Should a session's title say what it worked on?");
    expect("doc_md" in payload).toBe(false);
    expect(payload.category).toBe("review");
    expect("card" in payload).toBe(false);
  });

  // The routing table: for a context, which edges out of a node fire.
  const fired = (id: string, context: Record<string, string>) =>
    graph.edges.filter((e) => e.from === id && e.condition && evalCondition(e.condition, context)).map((e) => e.to);

  test("ground routes on goal and readiness: anything not ready or serving no goal parks; plan risk goes to the plan gate", () => {
    const ready = { readiness: "ready", goal_ref: "in-3:activation", risk: "low", outcome: "success" };
    expect(fired("ground", ready)).toEqual(["analyze"]);
    expect(fired("ground", { ...ready, risk: "review" })).toEqual(["analyze"]);
    expect(fired("ground", { ...ready, risk: "plan" })).toEqual(["plan"]);
    expect(fired("ground", { ...ready, goal_ref: "none" })).toEqual(["park"]);
    expect(fired("ground", { ...ready, goal_ref: "" })).toEqual(["park"]);
    expect(fired("ground", { ...ready, readiness: "not_actionable" })).toEqual(["park"]);
    expect(fired("ground", { ...ready, readiness: "needs_context" })).toEqual(["park"]);
    // Ground wrote nothing: park, never build.
    expect(fired("ground", { outcome: "success" })).toEqual(["park"]);
  });

  test("prove and red route on node JSON: no reproduction dissolves, no proof parks, no red check goes back to prove", () => {
    expect(fired("prove", { "prove.json": '{"reproduced":true}' })).toEqual(["red"]);
    expect(fired("prove", { "prove.json": '{"reproduced":false}' })).toEqual(["dissolve"]);
    // Prove ended without its proof, whether it failed or settled: never a dead end (ct-57659).
    expect(fired("prove", {})).toEqual(["unproven"]);
    expect(fired("prove", { outcome: "failure" })).toEqual(["unproven"]);
    expect(fired("prove", { "prove.json": '{"tried":"x"}' })).toEqual(["unproven"]);
    expect(fired("red", { "red.json": '{"red":true,"dir":"/d"}' })).toEqual(["implement"]);
    expect(fired("red", { "red.json": '{"red":false,"dir":"/d"}' })).toEqual(["prove"]);
    expect(fired("red", {})).toEqual(["prove"]);
  });

  test("a change to the line itself takes its own prove and build stations, and every way back to the builder finds implement_line", () => {
    const line = { category: "line" };
    expect(fired("analyze", { category: "code" })).toEqual(["prove"]);
    expect(fired("analyze", line)).toEqual(["prove_line"]);
    expect(fired("prove_line", { ...line, "prove_line.json": '{"reproduced":true}' })).toEqual(["red"]);
    expect(fired("prove_line", { ...line, "prove_line.json": '{"reproduced":false}' })).toEqual(["dissolve"]);
    expect(fired("red", { ...line, "red.json": '{"red":true}' })).toEqual(["implement_line"]);
    expect(fired("red", { ...line, "red.json": '{"red":false}' })).toEqual(["prove_line"]);
    expect(from(graph, "implement_line")).toEqual(["verify:handoff = done", "stopped:handoff = needs_context or handoff = blocked"]);
    expect(fired("verify", { ...line, outcome: "failure" })).toEqual(["implement_line"]);
    expect(fired("green", { ...line, outcome: "failure" })).toEqual(["implement_line"]);
    expect(fired("eval", { ...line, outcome: "failure", "eval.exit_code": "1" })).toEqual(["implement_line"]);
    expect(fired("review", { ...line, review_verdict: "changes" })).toEqual(["implement_line"]);
    expect(fired("reopen", line)).toEqual(["implement_line"]);
    expect(fired("rebase", { ...line, outcome: "failure", "rebase.exit_code": "1" })).toEqual(["implement_line"]);
  });

  test("after verify: code proves green, then every change meets the eval station, which owns its scope", () => {
    expect(fired("verify", { outcome: "success", category: "code" })).toEqual(["green"]);
    expect(fired("verify", { outcome: "success", category: "prompt" })).toEqual(["eval"]);
    // A change to the line itself proves green when prove left a check to rerun, then meets eval (line-map.md LX6).
    expect(fired("verify", { outcome: "success", category: "line" })).toEqual(["green"]);
    expect(fired("verify", { outcome: "failure", category: "code" })).toEqual(["implement"]);
    expect(fired("green", { outcome: "failure" })).toEqual(["implement"]);
    expect(fired("green", { outcome: "success" })).toEqual(["eval"]);
    expect(fired("eval", { outcome: "failure", "eval.exit_code": "1" })).toEqual(["implement"]);
    // No verdict on the change (no reps, nothing scored) is not the builder's to fix.
    expect(fired("eval", { outcome: "failure", "eval.exit_code": "2" })).toEqual(["unscored"]);
    expect(fired("eval", { outcome: "success" })).toEqual(["review"]);
  });

  test("review keeps its verdict routing; approve goes to the card, or to rebase once Ship was answered; a refused card goes back to its writer", () => {
    expect(from(graph, "implement")).toEqual(["verify:handoff = done", "stopped:handoff = needs_context or handoff = blocked"]);
    expect(from(graph, "review")).toEqual([
      "card_draft:review_verdict = approve and human.gate.selected != S",
      "rebase:review_verdict = approve and human.gate.selected = S",
      "implement:review_verdict = changes and category != line",
      "implement_line:review_verdict = changes and category = line",
      "rejected:review_verdict = reject",
    ]);
    // Before any answer, and after a Revise, an approved change goes to the card; after Ship, a fix round lands without one.
    expect(fired("review", { review_verdict: "approve" })).toEqual(["card_draft"]);
    expect(fired("review", { review_verdict: "approve", "human.gate.selected": "R" })).toEqual(["card_draft"]);
    expect(fired("review", { review_verdict: "approve", "human.gate.selected": "S" })).toEqual(["rebase"]);
    expect(fired("review", { review_verdict: "changes", "human.gate.selected": "S", category: "code" })).toEqual(["implement"]);
    expect(fired("review", { review_verdict: "reject", "human.gate.selected": "S" })).toEqual(["rejected"]);
    // A fix round's rebase and a CI round's build spend no visit: the caps are the default branch moving and ci_red_rounds.
    expect(graph.edges.filter((e) => e.free_visit).map((e) => `${e.from}->${e.to}:${e.free_visit}`)).toEqual(["review->rebase:rebase", "ship->implement:implement", "ship->implement_line:implement_line", "ship->ship:ship"]);
    // Rebase: the Ship answer's own visit plus three for the default branch moving; fix rounds' rebases are free.
    expect([graph.nodes.get("rebase")?.max_visits, graph.nodes.get("rebase")?.max_free_visits]).toEqual([4, 6]);
    expect([graph.nodes.get("implement")?.max_free_visits, graph.nodes.get("implement_line")?.max_free_visits]).toEqual([3, 3]);
    expect(graph.nodes.get("review")?.reviewer).toBe(true);
    expect(graph.nodes.get("implement")?.reviewer).toBeUndefined();
    expect(from(graph, "card_draft")).toEqual(["card_write:"]);
    expect(from(graph, "card")).toEqual(["decide:outcome = success", "card_write:outcome = failure"]);
    expect(from(graph, "watch")).toEqual(["exit:"]);
    expect(graph.nodes.get("watch")?.script).toBe("cast task update $task_id --watch-days $line.watch_days");
  });

  test("ship: a landed ship watches the cause, with or without a ship command; a refused ship stops at Not merged, resumable there", () => {
    expect(fired("ship", { outcome: "success", ...EMPTY_VARS })).toEqual(["watch"]);
    expect(fired("ship", { outcome: "success", ...ACME_VARS })).toEqual(["watch"]);
    expect(fired("ship", { outcome: "failure", "ship.exit_code": "1", ...ACME_VARS })).toEqual(["unshipped"]);
    expect(fired("ship", { outcome: "failure", "ship.exit_code": "1", ...EMPTY_VARS })).toEqual(["unshipped"]);
    // Cut off with no exit code (its timeout): nothing says it landed either.
    expect(fired("ship", { outcome: "failure", ...ACME_VARS })).toEqual(["unshipped"]);
    expect(fired("ship", { outcome: "failure", "ship.exit_code": "4", ...ACME_VARS })).toEqual(["ship"]);
    expect(fired("ship", { outcome: "failure", "ship.exit_code": "4", "ship.free.visits": "36", ...ACME_VARS })).toEqual(["in_line"]);
    expect(fired("ship", { outcome: "failure", "ship.exit_code": "5", ...EMPTY_VARS })).toEqual(["exit"]);
    for (const id of ["unshipped", "in_line"]) expect(graph.nodes.get(id)).toMatchObject({ machine: true, resume: "ship" });
    // No role answers for the line's machinery: a machine stop is told to the run's owner.
    expect(graph.machine_owner).toBeUndefined();
    expect(fired("ship", { outcome: "failure", "ship.exit_code": "3", ...ACME_VARS })).toEqual(["rebase"]);
  });

  test("ship: CI red (exit 7) goes back to the builder for three rounds a run, and a fourth red ends it not merged", () => {
    const red = (rounds: number, category = "code") => ({ outcome: "failure", "ship.exit_code": "7", "ship.json": JSON.stringify({ ci_red_rounds: rounds }), category });
    for (const n of [1, 2, 3]) {
      expect(fired("ship", red(n))).toEqual(["implement"]);
      expect(fired("ship", red(n, "line"))).toEqual(["implement_line"]);
    }
    expect(fired("ship", red(4))).toEqual(["ci_red"]);
    expect(fired("ship", red(4, "line"))).toEqual(["ci_red"]);
    expect(graph.nodes.get("ci_red")?.label).toBe("Not merged: CI stayed red");
    expect(graph.nodes.get("ci_red")?.stop).toStartWith("Not merged: CI stayed red");
    // Each builder's prompt names the brief the ship station wrote.
    for (const id of ["implement", "implement_line"]) expect(graph.nodes.get(id)?.prompt).toContain("When Ship sent it back, CI went red on the landing and nothing shipped: the CI brief, the same text as the task's latest blocker comment, is `$run_dir/$run_id-ci-brief.md`.");
  });

  test("the template names no path or tool of one project: everything per project comes from the profile", () => {
    const sources = [fs.readFileSync(path.join(TEMPLATE_DIR, "line.cast"), "utf-8"), ...Object.values(LINE_TEMPLATE_FILES)]
      .map((t) => t.replace(/^\s*(\/\/|#).*$/gm, ""));
    for (const text of sources) {
      expect(text).not.toContain("./evals");
      expect(text).not.toContain("docs/principles.md");
      expect(text).not.toContain("docs/prompting.md");
      expect(text).not.toContain("cast ws check");
      expect(text).not.toMatch(/\b400\b/);
      expect(text).not.toMatch(/watch-days \d|for a week/);
    }
  });

  // Every prompt, script, doc and card with the run's context laid over a profile.
  const rendered = (vars: Record<string, string>) => {
    const ctx: Record<string, string> = { task_id: "ct-1", task_title: "T", worktree: "line-ct-1", branch: "codecast/line-ct-1", default_branch: "main", run_id: "run_1", run_dir: "/r/cast-line/line-ct-1", category: "prompt", ...vars };
    const nodes = [...graph.nodes.values()];
    return {
      prompts: nodes.flatMap((n) => [n.prompt, n.doc, n.card]).filter(Boolean).map((t) => expandPromptVars(t!, graph, ctx)),
      scripts: Object.fromEntries(nodes.filter((n) => n.script).map((n) => [n.id, expandScriptVars(n.script!, ctx)])),
    };
  };

  test("renders with Acme's profile: its commands, principles, prompting, budget and watch days, and no $line left", () => {
    const { prompts, scripts } = rendered(ACME_VARS);
    for (const t of [...prompts, ...Object.values(scripts)]) expect(t).not.toMatch(/\$line\./);
    expect(scripts.verify).toContain("bash -c 'bun server/backend/scripts/line.ts check --base $default_branch'");
    expect(scripts.red).toContain("cmd='bun server/backend/scripts/line.ts prove --task $task_id --dir $run_dir'");
    expect(scripts.eval).toContain("cmd='bun server/backend/scripts/line.ts eval --base $default_branch --dir $run_dir --out $run_dir/reps.json'");
    expect(scripts.eval).toContain("cast line eval-result --reps \"$dir/reps.json\" --out \"$dir/eval-result.json\"");
    expect(scripts.ship).toContain("--run $run_id --dir $run_dir --into $default_branch'");
    expect(scripts.watch).toBe("cast task update 'ct-1' --watch-days '7'");
    const all = prompts.join("\n");
    expect(all).toContain("server/docs/line/principles.md");
    expect(all).toContain("server/docs/line/prompting.md");
    expect(all).toContain("about 400 changed lines");
  });

  test("renders with an empty profile: the defaults, and stations that pass with a note", () => {
    const { prompts, scripts } = rendered(EMPTY_VARS);
    for (const t of [...prompts, ...Object.values(scripts)]) expect(t).not.toMatch(/\$line\./);
    expect(scripts.verify).toContain("bash -c 'cast ws check'");
    expect(scripts.red).toContain("cmd=''");
    expect(scripts.eval).toContain("cmd=''");
    expect(scripts.ship).toContain("cmd=''");
    const all = prompts.join("\n");
    expect(all).toContain("principles, each with a stable id: https://github.com/codecast-sh/codecast/blob/main/docs/principles.md (the shared set)\n");
    expect(all).toContain("github.com/codecast-sh/codecast/blob/main/docs/prompting.md");
  });

  test("the runner's run dir sits in the repo's git directory, shared by every worktree, and is stable per task", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "line-rundir-"));
    try {
      spawnSync("git", ["init", "-q", repo]);
      const gitDir = fs.realpathSync(path.join(repo, ".git"));
      expect(fs.realpathSync(path.dirname(path.dirname(lineRunDir(repo, "line-ct-1"))))).toBe(gitDir);
      expect(lineRunDir(repo, "line-ct-1")).toEndWith("/cast-line/line-ct-1");
      expect(lineRunDir(path.join(os.tmpdir(), "no-such-repo-dir"), "x")).toBe(codecastPath("cast-line", "x"));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the review hand sees only branch, title and criteria", () => {
    const review = graph.nodes.get("review")!.prompt!;
    expect(review).toContain("$branch");
    expect(review).toContain("$task_title");
    expect(review).toContain("$acceptance_criteria");
    expect(review).toContain("$diff_base...$branch");
    expect(review).not.toContain("$task_description");
    expect(review).toContain("$verdict_command");
    expect(graph.nodes.get("analyze")?.prompt).toContain("cast task update $task_id --steps -");
    expect(graph.nodes.get("implement")?.prompt).toContain("cast task handoff $task_id");
    // A line cause (LX6) has its own prompts: the builder knows the line's own files are the change, and prove leaves a proof the line checks.
    for (const f of [".codecast/line.toml", ".codecast/line/line.cast", "cast expectations propose", "line-proof.json"]) expect(graph.nodes.get("implement_line")?.prompt).toContain(f);
    expect(graph.nodes.get("prove_line")?.prompt).toContain("$run_dir/line-proof.json");
    for (const id of ["prove", "implement"]) expect(graph.nodes.get(id)?.prompt).not.toMatch(/category `line`|For line:|line-proof/);
    expect(graph.nodes.get("prove")?.prompt).toContain("$run_dir/judge-defects.json");
  });

  test("script variables expand shell-quoted and leave $( alone; $human_message is empty when there is no note", () => {
    expect(expandScriptVars("cd \"$(cast ws path $worktree)\" && echo $task_title", { worktree: "line-ct-1", task_title: "it's; rm -rf" }))
      .toBe("cd \"$(cast ws path 'line-ct-1')\" && echo 'it'\\''s; rm -rf'");
    const drop = graph.nodes.get("drop")!.script!;
    expect(expandScriptVars(drop, { task_id: "ct-1" })).toBe(`note=''; cast task drop 'ct-1' -m "Dropped at the gate.\${note:+ $note}"`);
    expect(expandScriptVars(drop, { task_id: "ct-1", "human.message": "not worth it" })).toContain("note='not worth it';");
  });
});

// prototype.cast: the line for new work, extending line.cast. The stations it shares are line's own; these pin what it
// changes (Shape and Preview in place of the proof, the free station after the card) and run its two scripts.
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
      const ctx = { task_id: "ct-1", branch: "line-ct-1", run_dir: runDir(), ...EMPTY_VARS, ...DOWN };
      expect(await freeRunPreview(tmp, ctx)).toBe(false);
      run("preview", UP);
      expect(await freeRunPreview(tmp, ctx)).toBe(true);
      expect(downs()).toEqual(["ct-1"]);
      expect(fs.existsSync(path.join(runDir(), "preview.ran"))).toBe(false);
      expect(await freeRunPreview(tmp, ctx)).toBe(false);
      expect(downs()).toEqual(["ct-1"]);
    });
  });
});
