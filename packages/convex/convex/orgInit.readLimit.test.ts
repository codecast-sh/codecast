import { describe, expect, test } from "bun:test";
import { BIG, bigWorkspace, analysisInputsOver, meteredAction, OUTSIDER, READ_LIMIT } from "./orgInputs.testkit";
import { PAGE_BYTES, PAGE_ROWS, readAllPages, type InputPage } from "./orgInputPages";

// On Union the analyzer inputs passed Convex's 100 MB read limit on every call
// (ct-121353): one query took whole commits, docs and cards for a few fields.

const NOW = Date.now();
delete process.env.ANTHROPIC_API_KEY;

describe("the analyzer inputs of a workspace past the read limit", () => {
  test("every table is read, no query comes near the limit, and what a cap left out is named with its count", async () => {
    const { answer, charges } = await analysisInputsOver(bigWorkspace(NOW));
    expect(answer.unread).toEqual([]);
    // A page may run one row past its byte stop; nothing else reads a heavy table.
    // The unplaced reading has a budget and a failure path of its own (orgUnplaced).
    expect(charges.filter((c) => c.bytes >= READ_LIMIT / 4 && c.name !== "orgUnplaced:internalPart")).toEqual([]);

    expect(answer.projects).toHaveLength(1);
    expect(answer.plans).toHaveLength(BIG.plans);
    expect(answer.tasks).toMatchObject({ total: BIG.tasks, by_status: { open: 1200, done: 400 } });
    expect(answer.docs_by_type).toEqual({ note: 300 });
    expect(answer.sessions.total).toBe(1);
    expect(answer.org.roles.map((r: any) => [r.last_scope_event_at, r.idle])).toEqual(Array(BIG.roles).fill([NOW, false]));
    // The one recurring trigger sits behind 1,199 others.
    expect(answer.sessions.long_running.rows).toEqual([expect.objectContaining({ short_id: "jx2", routines: [expect.objectContaining({ title: `Trigger ${BIG.routines - 1}` })] })]);
    expect(answer.activity.areas[0]).toMatchObject({ repository: "acme/growth", path_prefix: "packages/web", commits_30d: 500 });
    expect(answer.activity.landing).toEqual({ window_days: 90, commits_searched: BIG.commits, truncated: false });
    expect(answer.people.members.find((m: any) => m.name === "Me")).toMatchObject({ commits: 500, decisions_answered: BIG.decisions });
    expect(answer.people.members.find((m: any) => m.name === "Mate")).toMatchObject({ calls_led: BIG.calls });

    expect(answer.cut).toEqual(expect.arrayContaining([
      { section: "docs", read: 300 },
      { section: "activity of acme/growth (30 days of commits)", read: 500, left_out: BIG.commits_in_window - 500 },
    ]));
    expect(answer.truncated).toMatchObject({ docs: true, plans: false, tasks: false, projects: false });
  }, 60_000);

  test("the same tables pass the limit when one query takes them whole", async () => {
    const { meteredDb } = meteredAction(bigWorkspace(NOW));
    const whole = (table: string, index: string, range: (q: any) => any, n: number) => meteredDb({ name: table, ask: "", bytes: 0 }).query(table).withIndex(index, range).order("desc").take(n);
    await expect(whole("commits", "by_repository_timestamp", (q) => q.eq("repository", "acme/growth"), 1200)).rejects.toThrow("Too many bytes read");
    await expect(whole("docs", "by_team_id", (q) => q.eq("team_id", "teams_acme"), 450)).rejects.toThrow("Too many bytes read");
  });

  test("a read that fails leaves the rest standing and is named; what would be wrong without it is left out", async () => {
    const { answer } = await analysisInputsOver(bigWorkspace(NOW), { fail: (_n, a) => a.read?.table === "commits" });
    expect(answer.unread).toEqual([
      { section: "commits of acme/growth (90 days)", reason: "Your request timed out" },
      { section: "activity and coverage", reason: "a section they are computed from was not read" },
      { section: "people", reason: "a section it is computed from was not read" },
    ]);
    // The roles' clocks run on tasks, plans and sessions, which were read.
    expect(answer.org.roles[0]).toMatchObject({ idle: false });
    expect(answer.activity).toBeUndefined();
    expect(answer.people).toBeUndefined();
    expect(answer.tasks.total).toBe(BIG.tasks);
    expect(answer.sessions.long_running.listed).toBe(1);
  }, 60_000);

  test("with a task read failing, no role is called idle: its clock is left out and named", async () => {
    const { answer } = await analysisInputsOver(bigWorkspace(NOW), { fail: (_n, a) => a.read?.table === "tasks" && a.read.status === "open" });
    expect(answer.unread).toContainEqual({ section: "when each role's scope last moved", reason: "a section it is computed from was not read" });
    expect(answer.org.roles).toHaveLength(BIG.roles);
    for (const r of answer.org.roles) for (const k of ["idle", "idle_days", "last_scope_event_at"]) expect(r).not.toHaveProperty(k);
  }, 60_000);

  test("with every part failing the answer still comes back, and names each section", async () => {
    const { answer } = await analysisInputsOver(bigWorkspace(NOW), { fail: (n) => n !== "orgInit:inputCaller" });
    expect(answer.workspace.name).toBe("Acme");
    expect(answer.org.roles).toEqual([]);
    const sections = answer.unread.map((u: any) => u.section);
    for (const s of ["projects", "docs", "open tasks", "the session scan (sessions, members, roles)", "long running sessions", "insights, chat, calls and open decisions", "stated goals from calls", "activity and coverage", "people"]) expect(sections).toContain(s);
  }, 60_000);

  test("a person outside the workspace gets nothing, and no page is read for them", async () => {
    const { answer, charges } = await analysisInputsOver(bigWorkspace(NOW), { as: OUTSIDER });
    expect(answer).toBeNull();
    expect(charges.map((c) => c.name)).toEqual(["orgInit:inputCaller"]);
  });
});

describe("readAllPages", () => {
  const pager = (total: number) => async (_r: any, cursor: string | null): Promise<InputPage> => {
    const from = Number(cursor ?? 0), rows = Array.from({ length: Math.min(10, total - from) }, (_, i) => from + i);
    return { rows, cursor: String(from + rows.length), done: from + rows.length >= total };
  };
  test("says more only when a row past the cap exists, or the page bound stopped it", async () => {
    expect(await readAllPages(pager(20), { table: "docs" }, 20)).toMatchObject({ more: false });
    expect(await readAllPages(pager(21), { table: "docs" }, 20)).toMatchObject({ more: true, rows: { length: 20 } });
    expect(await readAllPages(pager(100), { table: "docs" }, 1000, 3)).toMatchObject({ more: true, rows: { length: 30 } });
  });
  test("a page is a small share of the limit even with a session read beside each row", () => {
    expect(PAGE_BYTES * 4).toBeLessThan(READ_LIMIT);
    expect(PAGE_ROWS).toBeLessThanOrEqual(200);
  });
});
