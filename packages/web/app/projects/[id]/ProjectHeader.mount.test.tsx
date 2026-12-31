// A project's work board (cohesive build spec §5.3, D10, D17), mounted in
// jsdom over a fake store row. Proves: it opens on its Session view under one
// dense row (back, the name, status, lead, the views menu, Share); the other
// views (Tasks, Timeline, About, ...) are kept in the URL and bring back the
// id, the deadline and the goals it serves, with a one-press way back to the
// session and no charter, folder or progress bar in the header; an older link by Convex id moves to the `pj-` address;
// an old ?tab=updates link opens the Timeline; the header paints the STORE
// row, so a rename, a status pick and a deadline show in the same tick while
// the per view query still answers with the old row; the deadline is written
// on blur or Enter and never from a half typed year; and the phone header
// holds the title to two lines with the whole title as its tooltip.
// Run: bun test "app/projects/[id]/ProjectHeader.mount.test.tsx"
import { test } from "bun:test";
import assert from "node:assert/strict";
import { realInboxStore, restoreInboxStoreAfterAll } from "../../../components/__tests__/mockInboxStore";

restoreInboxStoreAfterAll();

async function verifyProjectHeader() {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const { mock } = await import("bun:test");
  const React = await import("react");
  const { act } = React;
  const { writeAsServerShape } = await import("../../../store/serverShape");
  const { projectTaskCounts } = await import("@codecast/shared/tasks");

  // ── the world the page reads ──
  const NOW = Date.UTC(2026, 8, 18, 12);
  const WS = "team:fixture-team";
  const PID = "p7".repeat(16); // a Convex id, so the per view query is asked
  const endOfLocalDay = (y: number, m: number, d: number) => new Date(y, m - 1, d, 23, 59, 59).getTime();
  const serverRow = {
    _id: PID, short_id: "pj-agentorg", title: "Agent org", status: "active", color: "violet", workspace: WS,
    description: "The org chart, roles and scopes.", project_path: "~/src/codecast", target_date: endOfLocalDay(2026, 11, 1),
    // The server's enrichment counts every readable task, dropped and agent filed ones too.
    task_counts: { total: 87, done: 12, in_progress: 0 }, plan_count: 1, doc_count: 1, created_at: 0, updated_at: 0,
  };
  const task = (id: string, status: string, over: Record<string, unknown> = {}) => ({ _id: id, short_id: `ct-${id}`, title: `Task ${id}`, status, project_id: PID, source: "human", workspace: WS, created_at: 0, updated_at: 0, ...over });
  const collections: Record<string, any[]> = {
    tasks: [task("1", "done"), task("2", "done"), task("3", "done"), task("4", "in_progress"), task("5", "open"), task("6", "backlog"), task("7", "dropped"), task("8", "open", { source: "agent" }), task("9", "open", { project_id: "another-project" })],
    plans: [{ _id: "plan-1", short_id: "pl-715", title: "Role page", status: "active", project_id: PID, workspace: WS, created_at: 0, updated_at: 0 }],
    docs: [{ _id: "doc-1", title: "Role page spec", doc_type: "spec", project_id: PID, workspace: WS, created_at: 0, updated_at: 0 }],
    initiatives: [{
      _id: "init-org", short_id: "in-1", title: "Agents run the company's routine work", status: "active", project_ids: [PID], health: "at_risk", workspace: WS, team_id: "fixture-team", user_id: "fixture-user-me", created_at: 0, updated_at: 0,
      metrics: [{ key: "weekly_active_teams", name: "Weekly active teams", target: "1,000" }],
      scoreboard: { weekly_active_teams: { value: "412", observed_at: NOW - 2 * 86_400_000, source: "https://example.com/board" } },
    }],
  };
  assert.deepEqual(projectTaskCounts(collections.tasks, [PID]), { total: 6, done: 3, in_progress: 1, open: 2 }, "the fixture: six rows on the project's board, three done");

  const env = { id: PID, phone: false, search: "", server: serverRow as Record<string, unknown> | undefined };
  const calls: string[] = [];
  const asked: unknown[] = [];
  const state: any = {
    // The Flows tab shows in a workspace with the Flows feature on (surfaceRules FEATURE_SURFACES).
    currentUser: { _id: "fixture-user-me", name: "Ashot" },
    clientState: { ui: { active_team_id: "fixture-team" } },
    teams: [{ _id: "fixture-team", name: "Fixture", features: { line: true } }, { _id: "home-team", name: "Codecast" }],
    projects: { [PID]: { ...serverRow } } as Record<string, any>,
    sessions: {} as Record<string, any>,
    syncMeta: { 'tasks:v2:{"workspace":"team","team_id":"fixture-team"}': { backfilledAt: 1 } },
    // What the store's action does to the draft (store/inboxStore updateProject).
    updateProject: (id: string, fields: Record<string, unknown>) => {
      calls.push(`updateProject:${id}:${JSON.stringify(fields)}`);
      const row = { ...state.projects[id] };
      writeAsServerShape(row, fields);
      state.projects = { ...state.projects, [id]: row };
    },
    // The page scopes the inbox beside it to the project (useProjectInboxScope).
    activeProjectFilter: null,
    setActiveProjectFilter: (key: string | null) => { state.activeProjectFilter = key; },
    setActiveBucketFilter: () => {},
    syncTable: () => {},
    setChipFilter: (_labels: unknown[], projects: Array<{ id: string }>) => { state.activeProjectFilter = projects[0]?.id ?? null; },
  };
  const useInboxStore = Object.assign((sel: any) => sel(state), { getState: () => state, setState: () => {} });
  mock.module("../../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore, useTrackedStore: () => state }));

  const noop = () => {};
  for (const h of ["useSyncProjects", "useSyncTasks", "useSyncPlans", "useSyncDocs"]) {
    const real = { ...(await import(`../../../hooks/${h}`)) };
    mock.module(`../../../hooks/${h}`, () => ({ ...real, [h]: noop }));
  }
  const realOrgTree = { ...(await import("../../../hooks/useSyncOrgTree")) };
  mock.module("../../../hooks/useSyncOrgTree", () => ({ ...realOrgTree, useSyncOrgTreeFeeder: () => ({ ready: true, missing: false, refused: false, retry: noop }) }));
  mock.module("../../../hooks/useSyncCollection", () => ({ useSyncCollection: () => ({ ready: true, refused: false, retry: noop }) }));
  mock.module("../../../hooks/useWorkspaceCollection", () => ({ useWorkspaceCollection: (key: string) => collections[key] ?? [] }));
  mock.module("../../../hooks/useCollectionRows", () => ({ useCollectionRows: (key: string, opts: any = {}) => (collections[key] ?? []).filter(opts.where ?? (() => true)).sort(opts.sort ?? (() => 0)) }));
  mock.module("../../../hooks/useWorkspaceArgs", () => ({ useWorkspaceArgs: () => ({ workspace: "team", team_id: "fixture-team" }), workspaceStamp: (a: any) => ({ workspace: a.workspace, team_id: a.team_id }) }));
  const realPhone = { ...(await import("../../../hooks/useIsPhone")) };
  mock.module("../../../hooks/useIsPhone", () => ({ ...realPhone, useIsPhone: () => env.phone, useMinWidth: () => !env.phone }));
  const realNow = { ...(await import("../../../hooks/useCoarseNow")) };
  mock.module("../../../hooks/useCoarseNow", () => ({ ...realNow, useCoarseNow: () => NOW, useNowWhen: () => NOW }));
  // The per view query: asked only with a real id, and answering with whatever the server last said.
  mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: (_fn: unknown, args: unknown) => { if (args !== "skip") asked.push(args); return { data: args === "skip" ? undefined : env.server, error: undefined, retry: noop }; } }));
  mock.module("../../../hooks/useProjectLead", () => ({ useProjectLead: () => ({ project: null, roles: [], lead: null, otherWorkspace: false }) }));
  const realNav = { ...(await import("next/navigation")) };
  mock.module("next/navigation", () => ({
    ...realNav,
    useParams: () => ({ id: env.id }),
    useRouter: () => ({ replace: (u: string) => { calls.push(`replace:${u}`); env.search = u.split("?")[1] ?? ""; }, push: (u: string) => calls.push(`push:${u}`) }),
    useSearchParams: () => new URLSearchParams(env.search),
    usePathname: () => `/projects/${env.id}`,
  }));
  mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
  mock.module("sonner", () => ({ toast: Object.assign((m: string) => calls.push(`toast:${m}`), { success: (m: string) => calls.push(`toast:${m}`), error: (m: string) => calls.push(`toast-error:${m}`) }) }));

  // Other surfaces' drawing: each says only that it is there.
  const mark = (name: string) => function Mark(props: any) { return React.createElement("div", { [`data-${name}`]: props?.projectId ?? "" }); };
  const through = ({ children }: any) => children;
  mock.module("../../tasks/page", () => ({ TaskListContent: mark("task-list") }));
  // The Session view is a whole conversation with its composer: stubbed like the other views.
  mock.module("../../../components/projects/ProjectSession", () => ({ ProjectSession: ({ project }: any) => React.createElement("div", { "data-project-session": project._id }) }));
  mock.module("../../tasks/[id]/page", () => ({ TaskDetailContent: () => null }));
  mock.module("../../../components/DetailSplitLayout", () => ({ DetailSplitLayout: ({ list }: any) => list }));
  mock.module("../../../components/AuthGuard", () => ({ AuthGuard: through }));
  mock.module("../../../components/DashboardLayout", () => ({ DashboardLayout: through }));
  mock.module("../../../components/repo/RepositoryLinks", () => ({ RepositoryLinks: mark("repository-links") }));
  mock.module("../../../components/ShareControl", () => ({ ShareControl: (props: any) => React.createElement("span", { "data-share": props.path, "data-share-token": props.publicShare?.token ?? "" }) }));
  mock.module("../../../components/ProjectUpdates", () => ({ ProjectUpdates: mark("project-updates") }));
  mock.module("../../../components/ProjectTimeline", () => ({ ProjectTimeline: (props: any) => React.createElement("div", { "data-project-timeline": props.projectId }) }));
  mock.module("../../../components/DocDates", () => ({ DocDates: () => null }));
  mock.module("../../../components/line/ProjectLineTab", () => ({ ProjectLineTab: mark("project-line") }));
  mock.module("../../../components/charter/CharterBlock", () => ({ CharterBlock: (props: any) => React.createElement("div", { "data-charter": props.title, "data-charter-goal": props.charter?.goal ?? "" }) }));
  mock.module("../../../components/charter/ProjectLeadChip", () => ({ ProjectLeadChip: ({ projectId }: any) => React.createElement("span", { "data-project-lead-chip": projectId }), ProjectLeadMark: () => null, HireLeadDialog: () => null }));
  const realScopeEditors = { ...(await import("../../../components/org/scope/ScopeEditors")) };
  mock.module("../../../components/org/scope/ScopeEditors", () => ({ ...realScopeEditors, InlineEdit: ({ value, placeholder, ariaLabel }: any) => React.createElement("span", { "data-inline-edit": ariaLabel }, value || placeholder) }));
  mock.module("../../../components/EntityIdPill", () => ({ EntityIdPill: ({ id, type }: any) => React.createElement("span", { "data-pill": `${type}:${id}` }, id) }));
  // A popover that is simply open: the list inside is what the test reads.
  mock.module("../../../components/ui/popover", () => ({ Popover: through, PopoverTrigger: through, PopoverAnchor: through, PopoverContent: ({ children }: any) => React.createElement("div", { "data-popover": true }, children) }));

  const { createRoot } = await import("react-dom/client");
  const { default: ProjectDetailPage } = await import("./page");
  let root = createRoot(document.getElementById("root")!);
  const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
  const qa = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
  const click = async (el: Element | null) => { assert.ok(el, "missing element"); await act(async () => { (el as HTMLElement).click(); }); };
  const type = async (el: Element | null, value: string) => {
    assert.ok(el, "missing field");
    await act(async () => { Object.getOwnPropertyDescriptor((dom.window as any).HTMLInputElement.prototype, "value")!.set!.call(el, value); el.dispatchEvent(new (dom.window as any).Event("input", { bubbles: true })); });
  };
  const key = (el: Element | null, k: string) => act(async () => { el!.dispatchEvent(new (dom.window as any).KeyboardEvent("keydown", { key: k, bubbles: true })); });
  const blur = (el: Element | null) => act(async () => { el!.dispatchEvent(new (dom.window as any).FocusEvent("focusout", { bubbles: true })); });
  const page = () => React.createElement(ProjectDetailPage);
  const mount = async () => { await act(async () => root.unmount()); root = createRoot(document.getElementById("root")!); await act(async () => root.render(page())); };
  // The fake store does not notify: a render reads what the action wrote.
  const repaint = () => act(async () => root.render(page()));
  const updates = (field: string) => calls.filter((c) => c.startsWith("updateProject:") && c.includes(`"${field}"`));

  // ── an older link by Convex id moves to the project's one address ──
  await mount();
  assert.equal(q("[data-project-page]")!.getAttribute("data-project-page"), PID);
  assert.equal(calls.filter((c) => c.startsWith("replace:")).at(-1), "replace:/projects/pj-agentorg", "the `pj-` form, the one a person copies");
  env.id = "pj-agentorg";
  calls.length = 0;
  await mount();
  assert.deepEqual(calls.filter((c) => c.startsWith("replace:")), [], "the `pj-` address stays");

  // ── it opens on its Session: one dense row, the name, status and lead, the views menu and Share ──
  assert.equal(q("[data-project-page]")!.getAttribute("data-scope-tab-active"), "sessions");
  assert.ok(q(`[data-project-session='${PID}']`), "it opens on the project's default session");
  let header = q("[data-intent-header]")!;
  assert.ok(header, "the board's header");
  assert.equal(q("[data-intent-stripe]"), null, "no stripe: the row is the header");
  assert.equal(header.querySelectorAll("[data-intent-row]").length, 1, "one row");
  assert.equal(q("[data-intent-back]")!.getAttribute("href"), "/projects", "back goes up to the Projects page");
  assert.equal(q("[data-project-title]")!.textContent, "Agent org");
  assert.equal(q("[data-project-title]")!.tagName, "H1");
  assert.equal(q("[data-project-title]")!.getAttribute("title"), "Agent org", "one line, its whole name the tooltip");
  assert.equal(q("[data-intent-id]"), null, "the session view leaves the id to the views menu");
  assert.equal(q("[data-project-pick='target']"), null, "and the deadline to the other views");
  assert.equal(q("[data-project-back-to-session]"), null, "already on the session");
  assert.ok(q("[data-project-view='sessions']"), "the views menu");
  assert.equal(state.activeProjectFilter, `pj:${PID}`, "the inbox beside the page lists the project's sessions");
  assert.equal(q("[data-project-inbox-filter]"), null, "so the page needs no inbox toggle");
  assert.equal(q("[data-share]")!.getAttribute("data-share"), "/projects/pj-agentorg");

  // ── another view, kept in the URL: the facts come back, and one press returns to the session ──
  env.search = "tab=tasks";
  await repaint();
  header = q("[data-intent-header]")!;
  assert.equal(q("[data-project-page]")!.getAttribute("data-scope-tab-active"), "tasks");
  assert.ok(q(`[data-task-list='${PID}']`), "the project's tasks");
  assert.equal(q("[data-project-session]"), null);
  assert.ok(q("[data-project-view='tasks']"), "the menu names the view on screen");
  assert.equal(q("[data-intent-id]")!.textContent, "pj-agentorg");
  const chips = q("[data-intent-chips]")!;
  assert.match(chips.querySelector("[data-project-pick='status']")!.textContent!, /Active/);
  assert.ok(chips.querySelector(`[data-project-lead-chip='${PID}']`), "who leads it");
  const deadline = () => q<HTMLElement>("button[data-project-pick='target']");
  assert.equal(deadline()!.getAttribute("data-intent-target"), "2026-11-01", "the deadline, as the day the viewer's calendar says");
  assert.equal(deadline()!.querySelector("[data-initiative-target]")!.getAttribute("data-initiative-target"), "ahead");
  const partOf = chips.querySelector(`[data-project-initiatives='${PID}']`)!;
  assert.match(partOf.textContent!, /^Serves/);
  assert.ok(partOf.querySelector("[data-pill='initiative:in-1']"), "the goal it serves");
  // What the project is for, its charter and repositories live on its About view, not in the header.
  for (const gone of ["[data-charter]", "[data-inline-edit='Project folder']", "[data-repository-links]", "[data-initiative-progress]", "[data-project-counts]"]) assert.equal(q(gone), null, `${gone} is not the header's`);
  assert.doesNotMatch(header.textContent!, /The org chart, roles and scopes\./);
  env.search = "tab=timeline";
  await repaint();
  assert.equal(q("[data-project-page]")!.getAttribute("data-scope-tab-active"), "timeline");
  assert.ok(q(`[data-project-timeline='${PID}']`));
  assert.equal(q("[data-task-list]"), null);
  env.search = "tab=about";
  await repaint();
  assert.ok(q("[data-project-about-tab]"), "About: what it is for, its charter, its repositories");
  assert.ok(q("[data-charter]"), "the charter edits in place on the About view");
  await click(q("[data-project-back-to-session]"));
  assert.equal(calls.at(-1), "replace:/projects/pj-agentorg", "the session is the bare address");
  await repaint();
  assert.ok(q(`[data-project-session='${PID}']`));
  // A link to the Updates tab the board no longer has opens the Timeline, where updates live.
  env.search = "tab=updates";
  await repaint();
  assert.equal(q("[data-project-page]")!.getAttribute("data-scope-tab-active"), "timeline");
  // The rest reads the Tasks view, where the deadline shows.
  env.search = "tab=tasks";
  await repaint();

  // ── local first: the header paints the store row, while the query still answers the old one ──
  await click(q("[data-project-title]"));
  await type(q("input[aria-label='Project title']"), "Agent organisation");
  await key(q("input[aria-label='Project title']"), "Enter");
  assert.deepEqual(updates("title"), [`updateProject:${PID}:${JSON.stringify({ title: "Agent organisation" })}`]);
  await repaint();
  assert.equal(env.server!.title, "Agent org", "the server has not answered yet");
  assert.equal(q("[data-project-title]")!.textContent, "Agent organisation", "the rename shows in the same tick");
  await click(qa("[data-popover] button").find((b) => b.textContent?.trim() === "Done") ?? null);
  assert.deepEqual(updates("status"), [`updateProject:${PID}:${JSON.stringify({ status: "done" })}`]);
  assert.ok(calls.includes("toast:Project marked as done"));
  await repaint();
  assert.equal(env.server!.status, "active");
  assert.match(q("[data-project-pick='status']")!.textContent!, /Done/, "the status pick shows before the toast fades");

  // ── the deadline: the header's one target day control ──
  const field = () => q<HTMLInputElement>("[data-project-pick='target'] input[type='date']");
  await click(deadline());
  assert.equal(field()!.value, "2026-11-01", "the field opens on the day it holds");
  await type(field(), "0002-11-01");
  assert.deepEqual(updates("target_date"), [], "a keystroke writes nothing");
  await blur(field());
  assert.deepEqual(updates("target_date"), [], "and a half typed year is not a day to store");
  assert.equal(field(), null);
  await click(deadline());
  await type(field(), "2026-12-24");
  await blur(field());
  assert.deepEqual(updates("target_date"), [`updateProject:${PID}:${JSON.stringify({ target_date: endOfLocalDay(2026, 12, 24) })}`], "blur writes the day, as the end of the viewer's own day");
  await repaint();
  assert.equal(deadline()!.getAttribute("data-intent-target"), "2026-12-24", "and the chip shows it while the query still says Nov 1");
  await click(deadline());
  await click(q("[data-project-pick='target'] [data-intent-target-clear]"));
  assert.equal(updates("target_date").at(-1), `updateProject:${PID}:${JSON.stringify({ target_date: null })}`, "Clear is the one way to remove it");
  await repaint();
  assert.equal(deadline()!.getAttribute("data-intent-target"), "", "cleared in the store wins over the day the query still holds");
  assert.match(deadline()!.textContent!, /No deadline/);

  // The query was only ever asked with the project's real id, never the short one.
  assert.ok(asked.length > 0);
  assert.deepEqual([...new Set(asked.map((a) => JSON.stringify(a)))], [JSON.stringify({ id: PID })]);
  // A short id the store does not hold yet asks the server nothing and waits for the feeder.
  asked.length = 0;
  env.id = "pj-unknown";
  await mount();
  assert.match(document.body.textContent!, /Loading project/);
  assert.deepEqual(asked, []);
  env.id = "pj-agentorg";

  // ── the phone header: two lines at most, the whole title as its tooltip ──
  env.phone = true;
  await mount();
  assert.match(q("[data-project-title]")!.className, /line-clamp-2/);
  assert.equal(q("[data-project-title]")!.getAttribute("title"), "Agent organisation");
  env.phone = false;

  // ── a project from another workspace says where it lives, never an empty list that is not true ──
  const home = "team:home-team";
  state.projects = { ...state.projects, [PID]: { ...state.projects[PID], workspace: home } };
  env.search = "";
  await mount();
  assert.match(q("[data-foreign-workspace]")!.textContent!, /This project lives in Codecast\. Switch to see its tasks\./);
  assert.equal(q("[data-task-list]"), null);
  assert.equal(q("[data-project-line]"), null);
  // Its Flow tab reads where the project lives, so it shows from here, under a note naming that workspace; a
  // link from before names it `tab=line`.
  env.search = "tab=line";
  await mount();
  assert.match(q("[data-foreign-workspace]")!.textContent!, /This project lives in Codecast\. You are reading its flow from here; switch to work in it\./);
  assert.ok(q("[data-project-line]"), "the Flow tab renders from another workspace");
  assert.equal(q("[data-task-list]"), null);
  env.search = "";

  await act(async () => root.unmount());
}

test("project board: one header row over Tasks, Timeline and Line, painted from the store row, at its `pj-` address", async () => {
  await verifyProjectHeader();
}, 600_000);
