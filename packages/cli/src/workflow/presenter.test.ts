import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseWorkflowSource } from "./parser";
import { PRESENTER_BASE, presentsDecision, stationBrief } from "./runner";
import { stationSubagents } from "./nodePrompt";
import { repoAddendum } from "../decideCheck";
import { validateWorkflow } from "./parser";
import { foldFlow } from "@codecast/shared/contracts/flowPool";
import { flowNodeOf, edgesOf } from "./flowGraphIn";
import { BUILTIN_WORKFLOW_TEMPLATES, LINE_TEMPLATE_FILES } from "./templates";

const graphWith = (gate: string) => parseWorkflowSource(`digraph g {
  start [shape=Mdiamond] exit [shape=Msquare]
  build [label="Build", backend=session, prompt="Build it for $task_id."]
  present [label="Present", backend=session, prompt="This line's addendum for $task_id."]
  decide [label="Decide", shape=hexagon${gate}, prompt="Ship it?"]
  start -> build -> present -> decide
  decide -> exit [label="[S] Ship"]
}`);

describe("the base presenter", () => {
  test("a station a human gate names as its asker reads its own prompt first, then the base", () => {
    const graph = graphWith(", asker=present");
    const brief = stationBrief(graph.nodes.get("present")!, graph, { task_id: "ct-7" });
    const base = brief.indexOf(PRESENTER_BASE);
    const own = brief.indexOf("This line's addendum for ct-7.");
    expect(own).toBe(0);
    expect(base).toBeGreaterThan(own);
    expect(brief.indexOf("## How to work")).toBeGreaterThan(base);
  });

  test("every other station, and a graph whose gate names no asker, gets its prompt alone", () => {
    const asked = graphWith(", asker=present");
    expect(stationBrief(asked.nodes.get("build")!, asked, { task_id: "ct-7" })).not.toContain(PRESENTER_BASE);
    const unasked = graphWith("");
    expect(presentsDecision(unasked.nodes.get("present")!, unasked)).toBe(false);
    expect(stationBrief(unasked.nodes.get("present")!, unasked, { task_id: "ct-7" })).not.toContain(PRESENTER_BASE);
  });

  test("only a human gate's asker presents: an asker attribute elsewhere does not", () => {
    const graph = parseWorkflowSource(`digraph g { start [shape=Mdiamond] exit [shape=Msquare]
      a [backend=session, prompt="a"] b [shape=box, asker=a, prompt="b"] start -> a -> b -> exit }`);
    expect(presentsDecision(graph.nodes.get("a")!, graph)).toBe(false);
  });

  test("the base is product-neutral, short, and written without emdashes", () => {
    expect(PRESENTER_BASE).toContain("cast decide");
    expect(PRESENTER_BASE).not.toMatch(/Acme|AgentWatch|codecast's line/);
    expect(PRESENTER_BASE).not.toContain("\u2014");
    expect(PRESENTER_BASE.split(/\s+/).length).toBeLessThan(1550);
    // The base reads no run variables: a line's addendum names its own record.
    expect(PRESENTER_BASE).not.toMatch(/\$[a-z_]+/);
  });

  test("it asks whether a person is needed before anything else, and a choice made by looking is its designs while every other carries a page", () => {
    const first = PRESENTER_BASE.indexOf("## ", PRESENTER_BASE.indexOf("\n"));
    expect(PRESENTER_BASE.slice(first)).toStartWith("## Whether to ask at all");
    expect(PRESENTER_BASE).toContain("post nothing");
    const words = PRESENTER_BASE.replace(/\s+/g, " ");
    expect(words).toContain("whether to build or ship it, is made by looking, so the card is its designs");
    expect(words).toContain("--design n=<picture or page>");
    expect(words).toContain("**Anything else**, such as wording, policy, data or money, has a published page");
    expect(PRESENTER_BASE).not.toContain("decision with no page");
  });

  test("no presenting text removes a checkout or a branch: the screenshot checkout stays and is named in the report", () => {
    const removal = /ws destroy|worktree (remove|prune)|land prune|branch\s+(-[dD]\b|--delete)|--force|reset --hard|git (clean|stash)|\brm -/;
    for (const text of ["cast ws destroy --force shots", "git branch -D shots", "git worktree remove shots"]) expect(text).toMatch(removal);
    const texts = { "presenter.md": PRESENTER_BASE, "line/card_write.md": LINE_TEMPLATE_FILES["line/card_write.md"], "prototype/present.md": LINE_TEMPLATE_FILES["prototype/present.md"] };
    expect(Object.entries(texts).filter(([, text]) => removal.test(text)).map(([file]) => file)).toEqual([]);
    for (const file of ["line/card_write.md", "prototype/present.md"]) {
      const words = LINE_TEMPLATE_FILES[file].replace(/\s+/g, " ");
      expect(words).toMatch(/leave (the|each) checkout and its branch as they are/);
      expect(words).toMatch(/Name (it|each) in your report's plain line/);
      expect(words).toContain("a local database with invented records");
    }
  });

  test("a repository's addendum is read after the base and before the line's own words", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-presenter-"));
    Bun.spawnSync(["git", "init", "-q", root]);
    fs.mkdirSync(path.join(root, ".codecast"));
    fs.writeFileSync(path.join(root, ".codecast", "presenter.md"), "Policy wording goes to its owner.\n");
    const nested = path.join(root, "a", "b");
    fs.mkdirSync(nested, { recursive: true });
    const cwd = process.cwd();
    try {
      expect(repoAddendum(nested)).toBe("Policy wording goes to its owner.");
      process.chdir(nested);
      const asked = graphWith(", asker=present");
      const brief = stationBrief(asked.nodes.get("present")!, asked, { task_id: "ct-7" });
      expect(brief.indexOf("# This team's addendum (.codecast/presenter.md)\n\nPolicy wording goes to its owner.")).toBeGreaterThan(brief.indexOf(PRESENTER_BASE));
      const graph = withPresenter();
      const [p] = stationSubagents(graph.nodes.get("build")!, graph, { task_id: "ct-7" });
      const addendum = p.prompt.indexOf("# This team's addendum");
      expect(addendum).toBeGreaterThan(p.prompt.indexOf(PRESENTER_BASE));
      expect(p.prompt.indexOf("# This line")).toBeGreaterThan(addendum);
    } finally {
      process.chdir(cwd);
      fs.rmSync(root, { recursive: true, force: true });
    }
    expect(repoAddendum(os.tmpdir())).toBe(null);
  });

  test("the shipped templates get it from the runner: no template inlines a copy of it", () => {
    const opening = PRESENTER_BASE.split("\n").slice(2, 4).join("\\n");
    for (const source of Object.values(BUILTIN_WORKFLOW_TEMPLATES)) expect(source).not.toContain(opening);
    expect(fs.existsSync(path.join(import.meta.dir, "presenter.md"))).toBe(true);
  });
});

const withPresenter = (extra = "") => parseWorkflowSource(`digraph g {
  graph [goal="Intro emails go to the address the contact asked for"]
  start [shape=Mdiamond] exit [shape=Msquare]
  build [label="Build", backend=session, prompt="Fix $task_id end to end."]
  presenter [subagent_of=build, label="Writes and posts the decision card", prompt="On this line, the answer that lands the change is Ship it; $task_id."]
  ${extra}
  decide [label="Decide", shape=hexagon, asker=build, prompt="Ship it?"]
  start -> build -> decide
  decide -> exit [label="[S] Ship"]
}`);

describe("the presenter as a subagent (flows.md FL12)", () => {
  test("the asker reads the work first, a short handoff to its presenter instead of the base, and how to work last", () => {
    const graph = withPresenter();
    const brief = stationBrief(graph.nodes.get("build")!, graph, { task_id: "ct-7", run_dir: "/r" });
    expect(brief.startsWith("# Intro emails go to the address the contact asked for\n\nFix ct-7 end to end.")).toBe(true);
    expect(brief).not.toContain(PRESENTER_BASE);
    expect(brief).toContain("start the `presenter` subagent");
    expect(brief).toContain("/r/subagents/presenter.md");
    expect(brief.indexOf("## How to work")).toBeGreaterThan(brief.indexOf("## Presenting a decision"));
  });

  test("the presenter reads that it works for the session, the base, then the line's addendum with its variables filled", () => {
    const graph = withPresenter();
    const [p] = stationSubagents(graph.nodes.get("build")!, graph, { task_id: "ct-7" });
    expect(p.name).toBe("presenter");
    expect(p.description).toBe("Writes and posts the decision card");
    expect(p.prompt.startsWith("You are the presenter for the session that started you.")).toBe(true);
    const base = p.prompt.indexOf(PRESENTER_BASE);
    expect(base).toBeGreaterThan(0);
    expect(p.prompt.indexOf("# This line\n\nOn this line, the answer that lands the change is Ship it; ct-7.")).toBeGreaterThan(base);
  });

  test("another subagent is listed by name in its station's brief and reads only its own prompt", () => {
    const graph = withPresenter(`repro [subagent_of=build, label="Reproduces a miss on today's code", prompt="Reproduce it for $task_id."]`);
    const brief = stationBrief(graph.nodes.get("build")!, graph, { task_id: "ct-7", run_dir: "/r" });
    expect(brief).toContain("- `repro`: Reproduces a miss on today's code");
    const subs = stationSubagents(graph.nodes.get("build")!, graph, { task_id: "ct-7" });
    expect(subs.map((s) => s.name)).toEqual(["presenter", "repro"]);
    expect(subs[1].prompt).toBe("Reproduce it for ct-7.");
  });

  test("a subagent is never a step: the flow is valid, and it draws on no path", () => {
    const graph = withPresenter();
    expect(validateWorkflow(graph)).toEqual([]);
    const folded = foldFlow([...graph.nodes.values()].map(flowNodeOf), edgesOf(graph));
    expect(folded.stations.map((s) => s.id)).not.toContain("presenter");
  });

  test("a subagent on an edge, without instructions, or of a station that has no session is refused", () => {
    const routed = parseWorkflowSource(`digraph g { start [shape=Mdiamond] exit [shape=Msquare]
      build [backend=session, prompt="b"] helper [subagent_of=build, label="h", prompt="h"] start -> build -> helper -> exit }`);
    expect(validateWorkflow(routed).join("\n")).toContain("is a subagent, not a step");
    const empty = parseWorkflowSource(`digraph g { start [shape=Mdiamond] exit [shape=Msquare]
      build [backend=session, prompt="b"] helper [subagent_of=build, label="h"] start -> build -> exit }`);
    expect(validateWorkflow(empty).join("\n")).toContain("has no prompt");
    const script = parseWorkflowSource(`digraph g { start [shape=Mdiamond] exit [shape=Msquare]
      s [shape=parallelogram, script="true"] helper [subagent_of=s, label="h", prompt="h"] start -> s -> exit }`);
    expect(validateWorkflow(script).join("\n")).toContain("only a session station's session starts subagents");
    const dangling = parseWorkflowSource(`digraph g { start [shape=Mdiamond] exit [shape=Msquare]
      build [backend=session, prompt="b"] helper [subagent_of=nobody, label="h", prompt="h"] start -> build -> exit }`);
    expect(validateWorkflow(dangling).join("\n")).toContain(`helper [subagent_of="nobody"] names no station`);
  });
});

test("a gate cannot name a station with one brief as its asker or answerer: it writes to both after the brief", () => {
  const graph = (role: string, attrs: string) => parseWorkflowSource(`digraph g {
    start [shape=Mdiamond]
    review [backend=session, agent=claude, prompt="review it"${attrs}]
    gate [shape=hexagon, ${role}=review, prompt="Ship?"]
    exit [shape=Msquare]
    start -> review -> gate
    gate -> exit [label="[A] Approve"]
  }`);
  for (const role of ["asker", "answerer"]) {
    expect(validateWorkflow(graph(role, ", one_brief=true")).join("\n")).toContain(`gate [${role}="review"]: review has one_brief=true`);
    expect(validateWorkflow(graph(role, "")).join("\n")).not.toContain("one_brief");
  }
});
