import { describe, expect, test } from "bun:test";
import { briefReadTargets, briefGoalRefs, compactPrinciples, GROUND_NOTE_MAX, goalRefLabel, groundUpdateBody, parseGroundReply, readyWithGoal, renderGoalsBrief, type GoalsBrief } from "./goalsBrief";

const NOW = Date.UTC(2026, 9, 2, 12);
const DAY = 86_400_000;

const brief: GoalsBrief = {
  workspace: "team:t1",
  workspace_name: "Codecast",
  initiatives: [
    {
      short_id: "in-12", title: "Retention", priority: "p1", owner: "@growth", health: "at_risk",
      description: "Teams that try it\nkeep using it.",
      metrics: [{ key: "week4_retention", name: "Week 4 retention", target: "40%" }],
      scoreboard: { week4_retention: { value: "31%", observed_at: NOW - 3 * DAY, source: "posthog" } },
      project_short_ids: ["pj-b"],
    },
    {
      short_id: "in-2", title: "Activation", priority: "p0", health: "none",
      metrics: [{ key: "first_session", name: "First session in 10 min", target: "80%" }],
      project_short_ids: [],
    },
  ],
  projects: [
    { short_id: "pj-b", title: "Onboarding", status: "active", priority: "p1", owner_role: "@growth", goal: "A new team runs an agent on day one", success_metrics: ["day 1 agent run 70%"], non_goals: ["billing"], risks: [] },
    { short_id: "pj-a", title: "Sync", status: "planning", goal: "No lost writes" },
  ],
};

describe("renderGoalsBrief", () => {
  test("prints initiatives by priority with metric refs, then project charters", () => {
    expect(renderGoalsBrief(brief, { now: NOW })).toBe(`# Goals of Codecast

A goal_ref is a metric ref (\`in-N:key\`), a project's short id, \`line\`, or \`none\`.

## Initiatives

### in-2 Activation (p0)
- \`in-2:first_session\` First session in 10 min: not reported yet, target 80%

### in-12 Retention (p1, owner @growth, at risk)
Teams that try it keep using it.
- \`in-12:week4_retention\` Week 4 retention: 31% of 40%, behind (3 days ago), from posthog
- projects: pj-b

## Projects

### pj-b Onboarding (p1, owner @growth, active)
- goal: A new team runs an agent on day one
- success: day 1 agent run 70%
- non-goals: billing

### pj-a Sync (planning)
- goal: No lost writes

## The flow

- \`line\` the flow doing its job: fewer expectation breaks a day, most new findings joining a problem it already knows, the fixes it ships holding, and every station working. Only a change to the flow itself serves it.
`);
  });

  test("--brief drops descriptions; principles lose their own title", () => {
    const out = renderGoalsBrief(brief, { now: NOW, brief: true, principles: "# Principles\n\nLocal first.\n" });
    expect(out).not.toContain("keep using it");
    expect(out.endsWith("## Principles\n\nLocal first.\n")).toBe(true);
  });

  test("principles over the cap render as ids and titles, whole principles only", () => {
    const area = (name: string, n: number) =>
      `## ${name}\n\n` + Array.from({ length: n }, (_, i) => `### PR-${name.toLowerCase()}-${i + 1} Title ${i + 1}\n\n${"Body text. ".repeat(60)}\n\nWhy: because.\n`).join("\n");
    const file = `# Principles\n\nIntro.\n\n${area("Code", 3)}\n${area("Design", 2)}`;
    const out = renderGoalsBrief(brief, { now: NOW, brief: true, principles: file });
    expect(out).toContain("## Principles\n\n- Code: PR-code-1 Title 1; PR-code-2 Title 2; PR-code-3 Title 3\n- Design: PR-design-1 Title 1; PR-design-2 Title 2\n\nFull text: docs/principles.md.\n");
    expect(out).not.toContain("Body text");
  });

  test("a compact form still over the cap drops whole principles and counts them", () => {
    const body = "## Code\n\n### PR-code-1 First\n\n### PR-code-2 Second\n\n### PR-code-3 Third";
    expect(compactPrinciples(body, 70)).toBe("- Code: PR-code-1 First\n\nFull text: docs/principles.md (2 more).");
  });

  test("a compact form names every file the principles came from", () => {
    const body = "## Code\n\n### PR-code-1 First\n\n## Store\n\n### CC-store-1 Second";
    expect(compactPrinciples(body, 200, ["https://x/principles.md", "docs/line/principles.md"])).toBe(
      "- Code: PR-code-1 First\n- Store: CC-store-1 Second\n\nFull text: https://x/principles.md, docs/line/principles.md.",
    );
  });

  test("an empty workspace says so in one line, and still offers the line's own goal", () => {
    const out = renderGoalsBrief({ workspace: "user:u", initiatives: [], projects: [] });
    expect(out).toStartWith("# Goals\n\nNo active initiatives and no project charters in this workspace.\n");
    expect(out).toContain("\n- `line` the flow doing its job");
  });

  test("one project's brief names the project before the workspace", () => {
    const out = renderGoalsBrief({ workspace: "team:t", workspace_name: "Union", project_title: "Agent Quality", initiatives: [], projects: [] });
    expect(out).toStartWith("# Goals of Agent Quality (Union)\n");
    expect(out).toContain("This project has no charter and no active initiative carries it.");
  });

  test("the order is stable whatever order the rows arrive in", () => {
    const reversed = { ...brief, initiatives: [...brief.initiatives].reverse(), projects: [...brief.projects].reverse() };
    expect(renderGoalsBrief(reversed, { now: NOW })).toBe(renderGoalsBrief(brief, { now: NOW }));
  });
});

describe("readyWithGoal (LE5)", () => {
  test("the line starts a cause ground marked ready with a goal it serves; none, a blank or no goal parks", () => {
    expect(readyWithGoal({ readiness: "ready", goal_ref: "in-1:retention" })).toBe(true);
    expect(readyWithGoal({ readiness: "ready", goal_ref: "line" })).toBe(true);
    for (const goal_ref of ["none", " none ", " ", undefined, null]) expect(readyWithGoal({ readiness: "ready", goal_ref })).toBe(false);
    expect(readyWithGoal({ readiness: "needs_context", goal_ref: "in-1" })).toBe(false);
  });
});

describe("groundUpdateBody", () => {
  test("maps the flags to the wire fields, normalizing case and dashes", () => {
    expect(groundUpdateBody({ goalRef: " in-12:week4_retention ", category: "Prompt", risk: "plan", readiness: "needs-context", readinessNote: " no repro yet " }))
      .toEqual({ goal_ref: "in-12:week4_retention", category: "prompt", risk: "plan", readiness: "needs_context", readiness_note: "no repro yet" });
  });

  test("empty strings clear, absent flags stay out", () => {
    expect(groundUpdateBody({ category: "", goalRef: "" })).toEqual({ category: "", goal_ref: "" });
    expect(groundUpdateBody({})).toEqual({});
  });

  test("a bad value names the flag and its choices", () => {
    expect(() => groundUpdateBody({ risk: "high" })).toThrow('--risk must be one of low, review, plan (or "" to clear)');
    expect(() => groundUpdateBody({ category: "docs" })).toThrow("--category must be one of code, prompt, ux, infra, data");
  });
});

describe("goalRefLabel", () => {
  test("names a project ref by its title and charter goal, a metric ref by its initiative and metric, and nothing else", () => {
    expect(goalRefLabel(brief, "pj-b")).toEqual({ name: "Onboarding", why: "A new team runs an agent on day one" });
    expect(goalRefLabel(brief, "in-12:week4_retention")).toEqual({ name: "Retention: Week 4 retention", why: "target 40%" });
    expect(goalRefLabel(brief, "none")).toBeNull();
    // A change to the line itself serves the line's own health (LM8), which every brief offers.
    expect(goalRefLabel(brief, "line")?.name).toBe("The flow");
    expect(briefGoalRefs(brief).has("line")).toBe(true);
    expect(goalRefLabel(brief, "pj-zz")).toBeNull();
  });
});

describe("parseGroundReply", () => {
  const refs = new Set(["none"]);
  const reply = (note: string) => ({ goal_ref: "none", category: "code", risk: "plan", readiness: "needs_context", note });
  test("keeps the note whole, so the question it ends with is never cut (ct-58683 lost its ask at 500 characters)", () => {
    const note = `${"The card showed one name. ".repeat(20)}Confirm whether the card's name set came from truncated data (a data or code bug) or from the grader's own context?`;
    const r = parseGroundReply(reply(note), refs);
    expect("fields" in r && r.fields.readiness_note).toBe(note);
  });
  test("a prediction rides only a metric the brief offers, and an empty one is absent", () => {
    const metricRefs = new Set(["none", "in-9:intros_a_week"]);
    const with_ = (prediction: string) => parseGroundReply({ ...reply("why"), prediction }, metricRefs);
    expect(with_("in-9:intros_a_week +5% in 21d :: evidence")).toMatchObject({ fields: { prediction: "in-9:intros_a_week +5% in 21d :: evidence" } });
    for (const p of ["", "in-8:other +5% in 7d :: x", "pr-1 +5% in 7d :: x", "in-9:intros_a_week"]) {
      const r = with_(p);
      expect("fields" in r && "prediction" in r.fields).toBe(false);
    }
  });
  test("a note past the cap ends at its last full sentence, never mid-word", () => {
    const r = parseGroundReply(reply("A whole sentence here. ".repeat(200)), refs);
    const kept = "fields" in r ? r.fields.readiness_note : "";
    expect(kept.length).toBeLessThanOrEqual(GROUND_NOTE_MAX);
    expect(kept.endsWith("here.")).toBe(true);
  });
});

describe("where an effect can be read", () => {
  const brief: GoalsBrief = {
    workspace: "team:t",
    initiatives: [{
      short_id: "in-9", title: "Cost per match", health: "none", metrics: [{ key: "intros_a_week", name: "Intros a week", target: "at least 60" }], project_short_ids: [],
      read_at: [
        { ref: "in-9:intros_a_week", name: "Intros a week", detects: "±164%" },
        { ref: "mw-17", name: "Funnel: Need to matched", detects: "±12%" },
        { ref: "env:union/second-side-replay", name: "union/second-side-replay", detects: null },
      ],
    }],
    projects: [],
  };
  test("the brief lists each place under its goal with what a read there detects", () => {
    const text = renderGoalsBrief(brief, { brief: true });
    expect(text).toContain("- predictions read at (smallest change a four-week read each side of ship detects): in-9:intros_a_week ±164% (Intros a week); mw-17 ±12% (Funnel: Need to matched); env:union/second-side-replay unknown (union/second-side-replay)");
  });
  test("a ground prediction may name any of those places, and nothing else", () => {
    const targets = briefReadTargets(brief);
    expect([...targets].sort()).toEqual(["env:union/second-side-replay", "in-9:intros_a_week", "mw-17"]);
    const reply = (prediction: string) => ({ goal_ref: "in-9:intros_a_week", category: "code", risk: "low", readiness: "ready", note: "n", prediction });
    const kept = parseGroundReply(reply("mw-17 +5pt in 28d :: evidence"), briefGoalRefs(brief), null, targets);
    expect("fields" in kept && kept.fields.prediction).toBe("mw-17 +5pt in 28d :: evidence");
    const dropped = parseGroundReply(reply("mw-99 +5pt :: evidence"), briefGoalRefs(brief), null, targets);
    expect("fields" in dropped && "prediction" in dropped.fields).toBe(false);
  });
});
