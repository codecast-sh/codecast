// `cast priorities`: what each verb posts, and how a priority prints.
import { describe, expect, test } from "bun:test";
import { useCliHarness } from "./externalDataCli.testHarness.js";
import { clearWorkspaceCache } from "./resolveWorkspace.js";
import type { PriorityProgressEvent } from "@codecast/shared/contracts/priorities";
import { formatHistory, formatPriorityDetail, formatPriorityLines, itemCritical, parseDoneAt, parseSnoozeUntil, priorityId } from "./prioritiesCommand.js";
import type { PriorityItem, PriorityRow, PrioritySessionItem, PriorityTaskItem } from "@codecast/shared/contracts/priorities";

const NOW = Date.UTC(2026, 10, 24, 18);
const HOUR = 3_600_000;

const row = (over: Partial<PriorityRow>): PriorityRow => ({
  _id: "p1", short_id: "pri-1", title: "Trusted evals", summary: "", status: "active", rank: 1, person_pos: null, ai_rank: 1, rank_source: "ai", serves: null, steps: [], items: [],
  counts: { critical_done: 3, critical_total: 6 }, workspace: "team:t1", user_id: "u1", owner: "Ada", owner_image: null, mine: true,
  first_seen_at: NOW - 30 * 24 * HOUR, last_active_at: NOW - 2 * HOUR, done_at: null, session_count: 0, session_count_more: false, sessions: [],
  status_set_by: "pass", correction_pending: false,
  ...over,
});

const FIXTURE: PriorityRow[] = [
  row({}),
  row({ short_id: "pri-4", title: "Priorities in Codecast", rank: 2, counts: { critical_done: 1, critical_total: 5 }, last_active_at: NOW - 20 * 60_000 }),
  row({ short_id: "pri-12", title: "Caller tools for the Delta desk that Charlie asked for last week", rank: null, status: "quiet", counts: { critical_done: 0, critical_total: 2 }, last_active_at: NOW - 9 * 24 * HOUR }),
  row({ short_id: "pri-7", title: "Deploy gate", rank: null, status: "done", done_at: Date.UTC(2026, 10, 19, 18), counts: { critical_done: 4, critical_total: 4 }, last_active_at: NOW - 5 * 24 * HOUR }),
  row({ short_id: "pri-9", title: "Eval loop", rank: 1, mine: false, owner: "Bea", counts: { critical_done: 2, critical_total: 3 }, last_active_at: NOW - 26 * HOUR }),
];

describe("output", () => {
  test("ls: one aligned line per priority: rank, id, title, critical path, status, last active", () => {
    const lines = formatPriorityLines(FIXTURE, NOW);
    expect(lines).toEqual([
      " #1  pri-1   Trusted evals                                     critical 3/6   active           2h ago",
      " #2  pri-4   Priorities in Codecast                            critical 1/5   active           20m ago",
      "  -  pri-12  Caller tools for the Delta desk that Charlie as…  critical 0/2   quiet            9d ago",
      "  -  pri-7   Deploy gate                                       critical 4/4   ✓ done Nov 19    5d ago",
      " #1  pri-9   Eval loop                                         critical 2/3   active           1d ago   · Bea",
    ]);
  });

  test("show: the rank says who placed it", () => {
    const detail = (over: Partial<PriorityRow>) => formatPriorityDetail({ ...row(over), other_sessions: [], corrections: [], shipped_sessions: [] }, NOW)[1];
    expect(detail({ rank: 3, rank_source: "person", person_pos: 2.5 })).toBe("active · #3 (you placed it) · critical 3/6 · last active 2h ago");
    expect(detail({ rank: 2 })).toBe("active · #2 (ranked by AI) · critical 3/6 · last active 2h ago");
    expect(detail({ rank: 2, rank_source: null, mine: false, owner: "Bea" })).toContain("active · #2 · critical 3/6");
  });

  test("show: the flat items best first, critical ones marked, a session naming what it stands for, done ones counted", () => {
    const at = NOW - HOUR;
    const session = (over: Partial<PrioritySessionItem>): PrioritySessionItem => ({ kind: "session", id: "c", short_id: "jx7", title: "", state: "idle", last_active_at: at, session_state: "idle", mine: true, started_by_viewer: true, ...over });
    const task = (over: Partial<PriorityTaskItem>): PriorityTaskItem => ({ kind: "task", id: "t", short_id: "ct-1", title: "", state: "unstarted", last_active_at: at, status: "open", priority: "medium", critical: false, created_at: at, by: "pass", ...over });
    const items: PriorityItem[] = [
      session({ short_id: "jx7abc1", title: "Fix the grader", state: "needs_you", session_state: "needs_you", task: "ct-12", task_status: "in_progress", task_priority: "high" }),
      session({ short_id: "jx7abc2", title: "Roll out evals", state: "working", session_state: "working", plan: "pl-3" }),
      { kind: "plan", id: "p", short_id: "pl-8", title: "Judge window", state: "idle", last_active_at: at, status: "active", done: 2, total: 5, by: "pass" },
      task({ short_id: "ct-14", title: "Grader faults under 10%", priority: "urgent", critical: true }),
      task({ short_id: "ct-20", title: "Docs" }),
      task({ short_id: "ct-9", title: "Old grader", state: "done", status: "done", priority: "high", critical: true }),
      session({ short_id: "jx7abc3", title: "Spike", state: "done", session_state: "done" }),
    ];
    const detail = formatPriorityDetail({
      ...row({ summary: "Grader faults are the last blocker.", serves: "in-5", session_count: 50, session_count_more: true, items }),
      other_sessions: [],
      corrections: [{ _id: "c1", text: "The grader shipped already", status: "pending", created_at: NOW }],
      shipped_sessions: [],
    }, NOW);
    expect(detail).toEqual([
      "pri-1  Trusted evals",
      "active · #1 (ranked by AI) · critical 3/6 · serves in-5 · 50+ sessions · last active 2h ago",
      "Grader faults are the last blocker.",
      "",
      "  needs you  session  jx7abc1  Fix the grader  for ct-12 · critical",
      "  working    session  jx7abc2  Roll out evals  for pl-3",
      "  idle       plan     pl-8     Judge window  2/5 tasks",
      "  unstarted  task     ct-14    Grader faults under 10%  critical",
      "  unstarted  task     ct-20    Docs",
      "  done       task     ct-9     Old grader  critical",
      "  done       session  jx7abc3  Spike",
      "",
      "Corrections",
      "  pending  The grader shipped already  c1",
    ]);
  });

  test("show: a session standing for a dropped high task is not critical; an empty priority says so; a cut list says so", () => {
    const base = { kind: "session", id: "c", short_id: "jx7abc1", title: "x", state: "idle", last_active_at: NOW, session_state: "idle", mine: true, started_by_viewer: true, task: "ct-1", task_priority: "high" } as const;
    expect(itemCritical({ ...base, task_status: "dropped" })).toBe(false);
    expect(itemCritical({ ...base, task_status: "open" })).toBe(true);
    expect(itemCritical({ ...base, task: undefined })).toBe(false);
    const detail = (over: Partial<PriorityRow>) => formatPriorityDetail({ ...row(over), other_sessions: [], corrections: [], shipped_sessions: [] }, NOW).slice(2);
    expect(detail({})).toEqual(["", "Nothing on it yet."]);
    expect(detail({ items: [{ ...base, state: "done" }], items_partial: true })).toEqual(["", "  done  session  jx7abc1  x  for ct-1 · critical","  Some of its tasks and plans are not listed."]);
  });

  test("history: a sparkline and a total per lane", () => {
    const lines = formatHistory({ days: ["2026-11-22", "2026-11-23", "2026-11-24"], lanes: [
      { key: "pri-1", short_id: "pri-1", title: "Trusted evals", status: "active", counts: [0, 2, 4], total: 6 },
      { key: "unassigned", short_id: null, title: "Unassigned", status: null, counts: [1, 0, 0], total: 1 },
    ] });
    expect(lines[1]).toContain("pri-1  Trusted evals");
    expect(lines[1]).toContain("6 typed");
    expect(lines[2]).toContain("Unassigned");
    expect(formatHistory({ days: ["2026-11-24"], lanes: [] })).toEqual(["Nothing typed in the last 1 days."]);
  });

  test("history: a teammate's lane names its owner, a cut read marks its total", () => {
    expect(formatHistory({ days: ["2026-11-23", "2026-11-24"], lanes: [
      { key: "pri-1", short_id: "pri-1", title: "Trusted evals", status: "active", counts: [3, 1], total: 4, truncated: true },
      { key: "pri-9", short_id: "pri-9", title: "Eval loop", status: "active", counts: [0, 2], total: 2, owner: "Bea" },
    ] })).toEqual([
      "                           11-23 → 11-24",
      "pri-1  Trusted evals       █▃  4+ typed",
      "pri-9  Eval loop      Bea  ▁█  2 typed",
    ]);
  });

  test("priority sessions: its owner's show adds its session, its done condition and the notes since it last looked", () => {
    const base = { ...row({}), other_sessions: [], corrections: [], shipped_sessions: [] };
    const lines = formatPriorityDetail({
      ...base,
      priority_session: { short_id: "jx7pri1", state: "dormant", host_offline: true },
      done_when: "ten people use it weekly",
      notes_since: [
        { source_kind: "session", source_session: "jx7ada1", source_line: "beta is done when ten people use it", text: "ten is the bar", wake: false, created_at: NOW - 2 * HOUR },
        { source_kind: "listener", source_line: "cl-280:14", text: "Ada said ship it", wake: true, created_at: NOW - HOUR },
      ],
    }, NOW);
    expect(lines).toContain("Session: jx7pri1 dormant · host offline");
    expect(lines).toContain("Done when: ten people use it weekly");
    expect(lines.some((l) => l.includes("session jx7ada1: ten is the bar"))).toBe(true);
    expect(lines).toContain('      from "beta is done when ten people use it"');
    expect(lines.some((l) => l.includes("call cl-280:14 · woke it: Ada said ship it"))).toBe(true);
    // A teammate is sent none of it, and sees none of it.
    expect(formatPriorityDetail(base, NOW).some((l) => l.startsWith("Session:") || l.startsWith("Notes"))).toBe(false);
    expect(formatPriorityDetail({ ...base, priority_session: null, notes_since: [] }, NOW).slice(-3)).toEqual(["Session: none yet", "", "No notes since you last looked."]);
    expect(formatPriorityDetail({ ...base, priority_session: { short_id: "jx7pri1", state: "closed", host_offline: false } }, NOW)).toContain("Session: jx7pri1 closed");
    // Cut at its cap: it says how many more wait.
    const note = { source_kind: "settle", text: "x", wake: false, created_at: NOW } as const;
    expect(formatPriorityDetail({ ...base, notes_since: [note], notes_more: 7 }, NOW).at(-1)).toBe("  7 more: show it again to read them");
  });

  test("progress: ls adds a column once any row has an estimate, ~ when unsure; show reads it with its basis and the one before, or asks its session for one", () => {
    const progress = { pct: 45, confidence: "medium", basis: "prototype in use; rollout left", at: NOW - 2 * HOUR } as const;
    const lines = formatPriorityLines([row({ progress }), row({ short_id: "pri-4", title: "Priorities in Codecast", progress: { ...progress, pct: 10, confidence: "low" } }), row({ short_id: "pri-5", title: "No estimate" })], NOW);
    expect(lines.map((l) => l.slice(0, 64))).toEqual([
      " #1  pri-1  Trusted evals             45%  critical 3/6   active",
      " #1  pri-4  Priorities in Codecast   ~10%  critical 3/6   active",
      " #1  pri-5  No estimate                    critical 3/6   active",
    ]);
    const base = { ...row({}), other_sessions: [], corrections: [], shipped_sessions: [], priority_session: null, done_when: "ten people use it" };
    const earlier = { kind: "estimate", pct: 20, confidence: "low", basis: "read", at: NOW - 26 * HOUR } as const;
    const goal = { kind: "goal", done_when: "ten people use it", at: NOW - 3 * HOUR } as const;
    const shown = (history: PriorityProgressEvent[], current = true) => formatPriorityDetail({ ...base, ...(current ? { progress } : {}), progress_history: history }, NOW).filter((l) => l.startsWith("Progress") || l.startsWith("  prototype"));
    expect(shown([earlier, { kind: "estimate", ...progress }])).toEqual(["Progress: 45% (medium confidence) · 2h ago · was 20% 1d ago", "  prototype in use; rollout left"]);
    expect(shown([earlier, goal, { kind: "estimate", ...progress }])[0]).toBe("Progress: 45% (medium confidence) · 2h ago · first against the goal set 3h ago");
    // The first estimate ever, after the first done condition, says neither.
    expect(shown([goal, { kind: "estimate", ...progress }])[0]).toBe("Progress: 45% (medium confidence) · 2h ago");
    expect(shown([earlier, goal], false)[0]).toMatch(/^Progress: reset by the goal change 3h ago; not estimated against it \(cast priorities set pri-1 --progress/);
    expect(formatPriorityDetail(base, NOW).some((l) => l.startsWith("Progress: not estimated (cast priorities set pri-1 --progress"))).toBe(true);
  });

  test("priority sessions: its owner's show has a spend line, its session in all and their priority sessions today, with no cap", () => {
    const base = { ...row({}), other_sessions: [], corrections: [], shipped_sessions: [] };
    const spend = { session_total_usd: 41.234, today_usd: 512.4 };
    expect(formatPriorityDetail({ ...base, priority_session: null, spend }, NOW)).toContain("Spend: $41.23 in all · your priority sessions today $512.40");
    // The server's placeholder cap (a deploy alias for older CLIs) is never shown.
    expect(formatPriorityDetail({ ...base, priority_session: null, spend: { ...spend, cap_usd: 1_000_000 } }, NOW)).toContain("Spend: $41.23 in all · your priority sessions today $512.40");
    // Not its owner: no spend is sent, and none is shown.
    expect(formatPriorityDetail(base, NOW).some((l) => l.startsWith("Spend:"))).toBe(false);
  });

  test("ls: evaluating ones in their own group after the active ones, each saying when its next check is", () => {
    const rows = [
      row({}),
      row({ short_id: "pri-5", title: "Beta live", rank: null, status: "evaluating", check_at: NOW + 2 * 24 * HOUR }),
      row({ short_id: "pri-6", title: "Docs", rank: null, status: "evaluating", check_at: NOW + 40 * 60_000 }),
      row({ short_id: "pri-8", title: "Search", rank: null, status: "evaluating" }),
    ];
    const lines = formatPriorityLines(rows.slice(1), NOW);
    for (const [i, word] of ["evaluating, check in 2d", "evaluating, check in 40m", "evaluating, no check set"].entries()) expect(lines[i]).toContain(word);
    expect(parseSnoozeUntil("40m", NOW)).toBe(NOW + 40 * 60_000);
  });

  test("done --at takes a date or a date and time", () => {
    expect(parseDoneAt("2026-12-20")).toBe(new Date(2026, 11, 20).getTime());
    expect(parseDoneAt("2026-12-20T15:00:00Z")).toBe(Date.UTC(2026, 11, 20, 15));
    expect(() => parseDoneAt("yesterday")).toThrow("is not a date");
  });

  test("ids: pri-N in any case, or a bare number", () => {
    expect(priorityId("PRI-3")).toBe("pri-3");
    expect(priorityId("3")).toBe("pri-3");
  });
});

describe("cast priorities on the wire", () => {
  const h = useCliHarness("priorities", async () => (await import("./prioritiesCommand.js")).registerPrioritiesCommand);
  const roster = { teams: [{ _id: "t1", name: "Acme" }], active_team_id: "t1" };

  const facts = "/cli/workflows/workspace-facts";

  test("bare `cast priorities` lists the active team's active priorities; --all and --json widen and reshape", async () => {
    clearWorkspaceCache();
    h.answer = (p) => (p === "/cli/teams" ? roster : p === facts ? { workspace: null } : { priorities: FIXTURE.slice(0, 2) });
    await h.run();
    expect(h.calls.filter((c) => c.path !== "/cli/teams" && c.path !== facts)).toEqual([{ path: "/cli/priorities/list", body: { open: true, team_id: "t1" } }]);
    expect(h.out()).toContain("pri-4  Priorities in Codecast");
    h.calls.length = 0;
    h.logs.length = 0;
    await h.run("ls", "--all", "--json", "--team", "personal");
    expect(h.calls.filter((c) => c.path !== "/cli/teams")).toEqual([{ path: "/cli/priorities/list", body: { all: true, personal: true } }]);
    expect(JSON.parse(h.out()).map((r: any) => r.short_id)).toEqual(["pri-1", "pri-4"]);
  });

  test("a session in a personal folder lists personal priorities, whatever team is active; --team still wins", async () => {
    clearWorkspaceCache();
    h.answer = (p) => (p === "/cli/teams" ? roster : p === facts ? { workspace: "personal" } : { priorities: [] });
    await h.run("ls");
    expect(h.calls.filter((c) => c.path !== "/cli/teams")).toEqual([
      { path: facts, body: { session: "s1" } },
      { path: "/cli/priorities/list", body: { open: true, personal: true } },
    ]);
    h.calls.length = 0;
    await h.run("ls", "--team", "Acme");
    expect(h.calls.filter((c) => c.path !== "/cli/teams")).toEqual([{ path: "/cli/priorities/list", body: { open: true, team_id: "t1" } }]);
  });

  test("bare `cast priorities` prints the active ones, then the evaluating ones under their own heading", async () => {
    clearWorkspaceCache();
    const evaluating = row({ short_id: "pri-5", title: "Beta live", rank: null, status: "evaluating", check_at: Date.now() + 2 * 24 * HOUR });
    h.answer = (p) => (p === "/cli/teams" ? roster : p === facts ? { workspace: null } : { priorities: [evaluating, ...FIXTURE.slice(0, 2)] });
    await h.run();
    const at = h.logs.indexOf("Evaluating");
    expect(at).toBeGreaterThan(0);
    expect(h.logs.slice(0, at).filter((l) => l.includes("pri-")).map((l) => l.trim().split(/\s+/)[1])).toEqual(["pri-1", "pri-4"]);
    expect(h.logs[at + 1]).toContain("pri-5");
    expect(h.logs[at + 1]).toContain("evaluating, check in 2d");
  });

  test("before any pass it says when the first runs; a pass far behind says so above the list", async () => {
    clearWorkspaceCache();
    const now = Date.now();
    h.answer = (p) => (p === "/cli/teams" ? roster : { priorities: [], own_truncated: false, teammates_truncated: false, behind_by_ms: null, next_pass_at: now + 2 * HOUR + 60_000 });
    await h.run();
    expect(h.logs).toEqual(["No priorities yet — the first pass runs in 2h."]);
    h.logs.length = 0;
    h.answer = (p) => (p === "/cli/teams" ? roster : { priorities: FIXTURE.slice(0, 1), own_truncated: false, teammates_truncated: false, behind_by_ms: 30 * HOUR + 5 * 60_000, next_pass_at: now });
    await h.run();
    expect(h.logs[0]).toBe("Behind by 30h: the pass has not caught up with your newest work.");
    h.logs.length = 0;
    h.answer = (p) => (p === "/cli/teams" ? roster : { priorities: [], own_truncated: false, teammates_truncated: false, behind_by_ms: HOUR, next_pass_at: now });
    await h.run();
    expect(h.logs).toEqual(["No active priorities. cast priorities ls --all shows the rest."]);
  });

  test("tell, set, link, unlink and done --at post their words with the calling session; the server stamps the rest", async () => {
    clearWorkspaceCache();
    h.answer = (p, body) => (p === "/cli/priorities/tell" ? { short_id: body.short_id, delivered: !!body.wake, session: { state: body.wake ? "running" : "none" } }
      : p === "/cli/priorities/set" ? { short_id: body.short_id, done_when: body.done_when }
        : p === "/cli/priorities/link" ? { short_id: body.short_id, ref: body.ref, linked: true }
          : row({ short_id: body.short_id }));
    await h.run("tell", "pri-3", "ten", "people", "is", "the", "bar");
    await h.run("tell", "3", "it shipped", "--wake");
    await h.run("set", "pri-3", "--done-when", "ten people use it");
    await h.run("link", "pri-3", "ct-12");
    await h.run("unlink", "pri-3", "pl-4");
    await h.run("done", "pri-3", "--at", "2026-12-20");
    await h.run("done", "pri-3");
    expect(h.calls).toEqual([
      { path: "/cli/priorities/tell", body: { short_id: "pri-3", text: "ten people is the bar", conversation_id: "s1" } },
      { path: "/cli/priorities/tell", body: { short_id: "pri-3", text: "it shipped", wake: true, conversation_id: "s1" } },
      { path: "/cli/priorities/set", body: { short_id: "pri-3", done_when: "ten people use it", conversation_id: "s1" } },
      { path: "/cli/priorities/link", body: { short_id: "pri-3", ref: "ct-12", conversation_id: "s1" } },
      { path: "/cli/priorities/link", body: { short_id: "pri-3", ref: "pl-4", unlink: true, conversation_id: "s1" } },
      { path: "/cli/priorities/done", body: { short_id: "pri-3", at: new Date(2026, 11, 20).getTime(), conversation_id: "s1" } },
      { path: "/cli/priorities/done", body: { short_id: "pri-3", conversation_id: "s1" } },
    ]);
    expect(h.logs.slice(0, 2)).toEqual(["ok note on pri-3; no orchestrator is running, so it is kept for the next one", "ok note on pri-3, woke its session"]);
  });

  test("set --goal posts the brief, refusing one over 100 characters; check posts its time", async () => {
    clearWorkspaceCache();
    h.answer = (p, body) => (p === "/cli/priorities/set" ? { short_id: body.short_id, ...("done_when" in body ? { done_when: body.done_when } : {}), ...("goal_brief" in body ? { goal_brief: body.goal_brief } : {}) }
      : row({ short_id: body.short_id, status: "evaluating", check_at: body.at }));
    await h.run("set", "pri-3", "--goal", "Ten teams use the beta weekly");
    await h.run("set", "pri-3", "--done-when", "ten teams use it weekly for a month", "--goal", "Ten teams on the beta");
    const before = Date.now();
    await h.run("check", "pri-3", "--at", "2d");
    expect(h.calls.slice(0, 2)).toEqual([
      { path: "/cli/priorities/set", body: { short_id: "pri-3", goal_brief: "Ten teams use the beta weekly", conversation_id: "s1" } },
      { path: "/cli/priorities/set", body: { short_id: "pri-3", done_when: "ten teams use it weekly for a month", goal_brief: "Ten teams on the beta", conversation_id: "s1" } },
    ]);
    expect(h.calls[2].path).toBe("/cli/priorities/check");
    expect(h.calls[2].body.at).toBeGreaterThanOrEqual(before + 2 * 24 * HOUR);
    expect(h.logs.slice(0, 3)).toEqual(["ok pri-3 goal: Ten teams use the beta weekly", "ok pri-3 done when: ten teams use it weekly for a month", "ok pri-3 goal: Ten teams on the beta"]);
    h.calls.length = 0;
    await expect(h.run("set", "pri-3", "--goal", "x".repeat(101))).rejects.toThrow(/exit 1/);
    await expect(h.run("set", "pri-3")).rejects.toThrow(/exit 1/);
    expect(h.calls).toEqual([]);
  });

  test("set --progress posts the estimate with its confidence and basis; a stray --basis or a non-number is refused before posting", async () => {
    clearWorkspaceCache();
    h.answer = (p, body) => (p === "/cli/priorities/set" ? { short_id: body.short_id, progress: { pct: body.progress, confidence: body.confidence, basis: body.basis, at: 1 } } : row({ short_id: body.short_id }));
    await h.run("set", "pri-3", "--progress", "45%", "--confidence", "medium", "--basis", "prototype in use; rollout left");
    expect(h.calls).toEqual([{ path: "/cli/priorities/set", body: { short_id: "pri-3", progress: 45, confidence: "medium", basis: "prototype in use; rollout left", conversation_id: "s1" } }]);
    expect(h.logs.at(-1)).toBe("ok pri-3 progress: 45% (medium confidence)");
    h.calls.length = 0;
    await expect(h.run("set", "pri-3", "--basis", "x")).rejects.toThrow(/exit 1/);
    for (const bad of ["most", "", "0x10", "-5"]) await expect(h.run("set", "pri-3", "--progress", bad)).rejects.toThrow(/exit 1/);
    expect(h.calls).toEqual([]);
  });

  test("tell and done --at refuse without exact evidence of the calling session, rather than guess it from recent session files", async () => {
    clearWorkspaceCache();
    h.callingSession = undefined;
    await expect(h.run("tell", "pri-3", "ten people")).rejects.toThrow(/exit 1/);
    await expect(h.run("done", "pri-3", "--at", "2026-12-20")).rejects.toThrow(/exit 1/);
    expect(h.calls).toEqual([]);
    expect(h.out()).toContain("could not tell which session this is");
  });

  test("a write any caller may make names the calling session only from exact evidence, never the recent-file guess", async () => {
    clearWorkspaceCache();
    h.callingSession = undefined;
    h.answer = (p, body) => (p === "/cli/priorities/set" ? { short_id: body.short_id, done_when: body.done_when } : p === "/cli/priorities/link" ? { short_id: body.short_id, ref: body.ref, linked: true } : row({ short_id: body.short_id ?? "pri-3" }));
    await h.run("set", "pri-3", "--done-when", "ten people use it");
    await h.run("link", "pri-3", "ct-12");
    await h.run("rename", "pri-3", "Grader");
    await h.run("done", "pri-3");
    await h.run("session", "move", "jx7abc1", "pri-3");
    await h.run("session", "not-this", "jx7abc1");
    for (const verb of ["set-aside", "close", "restore"]) await h.run(verb, "pri-3");
    await h.run("rank", "pri-3", "2");
    await h.run("snooze", "pri-3", "2d");
    await h.run("merge", "pri-3", "--into", "pri-4");
    expect(h.calls.every((c) => !("conversation_id" in c.body))).toBe(true);
    expect(h.calls).toHaveLength(12);
  });

  test("show from a session marks the notes it was shown as read, up to the newest", async () => {
    clearWorkspaceCache();
    const note = (text: string, created_at: number) => ({ source_kind: "settle", text, wake: false, created_at });
    h.answer = (p) => (p === "/cli/priorities/show" ? { ...row({}), other_sessions: [], corrections: [], shipped_sessions: [], notes_since: [note("a", 5), note("b", 9)] } : { marked: true });
    await h.run("show", "pri-1", "--json");
    expect(h.calls.map((c) => [c.path, c.body])).toEqual([
      ["/cli/priorities/show", { short_id: "pri-1" }],
      ["/cli/priorities/notes-seen", { short_id: "pri-1", seen_at: 9, conversation_id: "s1" }],
    ]);
  });

  test("show still prints when the notes-seen mark is refused", async () => {
    clearWorkspaceCache();
    const note = { source_kind: "settle", text: "path complete", wake: true, created_at: 9 };
    h.answer = (p) => (p === "/cli/priorities/show" ? { ...row({}), other_sessions: [], corrections: [], shipped_sessions: [], notes_since: [note] } : { error: "someone else is driving this session's turn" });
    await h.run("show", "pri-1", "--json");
    expect(h.calls.map((c) => c.path)).toEqual(["/cli/priorities/show", "/cli/priorities/notes-seen"]);
    expect(JSON.parse(h.logs.find((l) => l.startsWith("{"))!)).toMatchObject({ short_id: "pri-1", notes_since: [note] });
  });

  test("the person's controls post what they name", async () => {
    clearWorkspaceCache();
    h.answer = (p, body) => (p === "/cli/teams" ? roster : p === "/cli/priorities/run" ? { scheduled: ["team:t1"], note: "A pass is running." } : row({ short_id: body.short_id, rank: body.to ?? 1 }));
    await h.run("rank", "pri-3", "2");
    await h.run("set-aside", "pri-3");
    await h.run("restore", "pri-3");
    await h.run("run");
    expect(h.calls.filter((c) => c.path !== "/cli/teams" && c.path !== facts)).toEqual([
      { path: "/cli/priorities/move", body: { short_id: "pri-3", to: 2, conversation_id: "s1" } },
      { path: "/cli/priorities/set-aside", body: { short_id: "pri-3", conversation_id: "s1" } },
      { path: "/cli/priorities/restore", body: { short_id: "pri-3", conversation_id: "s1" } },
      { path: "/cli/priorities/run", body: { team_id: "t1" } },
    ]);
    expect(h.logs).toEqual(["ok pri-3 now #2", "ok pri-3 set aside", "ok pri-3 active", "A pass is running."]);
    h.logs.length = 0;
    await h.run("set-aside", "pri-3", "--json");
    expect(JSON.parse(h.out())).toMatchObject({ short_id: "pri-3", session_count: 0 });
  });

  test("overrides and corrections post what they name; an old pri-N/sK names its priority", async () => {
    clearWorkspaceCache();
    h.answer = (p, body) => (p === "/cli/priorities/correct" ? { _id: "c1", text: body.text, status: "pending", created_at: NOW } : p === "/cli/priorities/correction-delete" ? { deleted: "c1" } : row({ short_id: p === "/cli/priorities/merge" ? body.into : body.short_id ?? "pri-3" }));
    await h.run("rename", "3", "Grader", "in", "prod");
    await h.run("done", "pri-3");
    await h.run("merge", "pri-3", "--into", "4");
    await h.run("session", "move", "jx7abc1", "PRI-3/S2");
    await h.run("session", "move", "jx7abc2", "pri-3");
    await h.run("session", "not-this", "jx7abc1");
    await h.run("correct", "pri-3/s2", "the", "grader", "already", "shipped");
    await h.run("correct", "3", "not", "mine");
    await h.run("correction", "delete", "c1");
    expect(h.calls).toEqual([
      { path: "/cli/priorities/rename", body: { short_id: "pri-3", title: "Grader in prod", conversation_id: "s1" } },
      { path: "/cli/priorities/done", body: { short_id: "pri-3", conversation_id: "s1" } },
      { path: "/cli/priorities/merge", body: { short_id: "pri-3", into: "pri-4", conversation_id: "s1" } },
      { path: "/cli/priorities/session-move", body: { session: "jx7abc1", short_id: "pri-3", conversation_id: "s1" } },
      { path: "/cli/priorities/session-move", body: { session: "jx7abc2", short_id: "pri-3", conversation_id: "s1" } },
      { path: "/cli/priorities/session-not-this", body: { session: "jx7abc1", conversation_id: "s1" } },
      { path: "/cli/priorities/correct", body: { short_id: "pri-3", text: "the grader already shipped", conversation_id: "s1" } },
      { path: "/cli/priorities/correct", body: { short_id: "pri-3", text: "not mine", conversation_id: "s1" } },
      { path: "/cli/priorities/correction-delete", body: { correction_id: "c1" } },
    ]);
    expect(h.logs).toEqual([
      "ok pri-3 renamed", "ok pri-3 done", "ok pri-3 merged into pri-4",
      "ok jx7abc1 -> pri-3", "ok jx7abc2 -> pri-3", "ok jx7abc1 is not part of pri-3",
      "ok correction c1 on pri-3: the next pass reads it", "ok correction c1 on pri-3: the next pass reads it", "ok correction c1 deleted",
    ]);
  });

  test("show prints the flat list, and --json the row as the server sends it", async () => {
    const sent = { ...row({ items: [{ kind: "task", id: "t", short_id: "ct-14", title: "Grader", state: "working", last_active_at: NOW, status: "in_progress", priority: "high", critical: true, created_at: NOW, by: "pass" }] }), other_sessions: [], corrections: [], shipped_sessions: [] };
    h.answer = () => sent;
    await h.run("show", "pri-1");
    expect(h.calls).toEqual([{ path: "/cli/priorities/show", body: { short_id: "pri-1" } }]);
    expect(h.logs).toContain("  working  task  ct-14  Grader  critical");
    h.logs.length = 0;
    await h.run("show", "1", "--json");
    expect(JSON.parse(h.out())).toEqual(sent);
  });

  test("milestones are gone: the verb is unknown, and a target is pri-N or pri-N/sK; nothing is posted otherwise", async () => {
    await expect(h.run("milestone", "done", "pri-3/s1")).rejects.toThrow(/exit 1/);
    expect(h.out()).toContain("priorities no longer have milestones");
    await expect(h.run("session", "move", "jx7abc1", "pri-3/s1/x")).rejects.toThrow(/exit 1/);
    await expect(h.run("session", "move", "jx7abc1", "pri-3/")).rejects.toThrow(/exit 1/);
    await expect(h.run("correct", "pri-3/x", "wrong")).rejects.toThrow(/exit 1/);
    await expect(h.run("correct", "ct-3", "wrong")).rejects.toThrow(/exit 1/);
    expect(h.calls).toHaveLength(0);
  });

  test("a rank needs a whole number, and show a priority id; nothing is posted otherwise", async () => {
    await expect(h.run("rank", "pri-3", "first")).rejects.toThrow(/exit 1/);
    await expect(h.run("show", "ct-3")).rejects.toThrow(/exit 1/);
    expect(h.calls).toHaveLength(0);
  });

  test("history sends the days and the local clock's offset", async () => {
    clearWorkspaceCache();
    h.answer = (p) => (p === "/cli/teams" ? roster : { days: ["2026-11-24"], lanes: [] });
    await h.run("history", "--days", "7");
    expect(h.calls.at(-1)).toEqual({ path: "/cli/priorities/history", body: { days: 7, tz_offset_minutes: new Date().getTimezoneOffset(), team_id: "t1" } });
  });
});
