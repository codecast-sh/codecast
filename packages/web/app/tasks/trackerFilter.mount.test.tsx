// THE TASKS PAGE, BY TRACKER.
//
// /tasks mounted in the dashboard shell over its cached rows: the Tracker
// filter (offered only where the workspace uses a tracker), the tracker mark on
// each row of a mixed list, grouping by tracker in the list and on the board,
// and the URL and saved view that carry both.
// Run: cd packages/web && bun test --isolate app/tasks/trackerFilter.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, mountSurface, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

const { mountPage } = installDom("https://app.test/tasks");
await installMissingBackend();
await seedViewer();

const React = await import("react");
const act: (cb: () => unknown) => Promise<void> = (React as any).act;
const { useInboxStore } = await import("../../store/inboxStore");
const { default: TasksPage, TaskListContent } = await import("./page");
const { useTrackerSources } = await import("../../hooks/useSyncIssueSyncSources");

const now = Date.now();
const row = (tag: string, title: string, external?: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  _id: fixtureId(tag), short_id: `ct-${tag}`, title, status: "open", priority: "medium", task_type: "task",
  source: "human", creator_id: VIEWER_ID, team_id: TEAM_ID, workspace: `team:${TEAM_ID}`, created_at: now - 86_400_000, updated_at: now - 60_000,
  ...(external ? { external: { id: tag, url: `https://tracker.test/${tag}`, remote_updated_at: now, synced_at: now, ...external } } : {}),
  ...over,
});
const OWN = "Own task one";
const HUB = "Fix the webhook retry";
const LIN = "Cycle planning notes";
const ownTask = () => row("own1", OWN);
const hubTask = () => row("hub1", HUB, { provider: "github", identifier: "acme/api#12", repo: "acme/api" });
const linTask = () => row("lin1", LIN, { provider: "linear", identifier: "ENG-4", team_key: "ENG" });
const source = (id: string, provider: string, kind: string, name: string) => ({ _id: id, external_id: name, provider, kind, name, status: "active", team_id: TEAM_ID, workspace: `team:${TEAM_ID}`, created_at: now, updated_at: now });

/** The store as a workspace holds it before the page opens. */
function seed(tasks: unknown[], sources: unknown[] = [], taskView?: Record<string, unknown>) {
  const s = useInboxStore.getState();
  useInboxStore.setState({
    tasks: {}, issueSyncSources: {},
    clientState: { ...s.clientState, ui: { ...s.clientState.ui, task_view: taskView } },
  } as any);
  s.syncTable("tasks", tasks as any);
  if (sources.length) s.syncTable("issueSyncSources", sources as any);
}

// The row is the smallest element holding both the task's title and its short id.
const rowOf = (c: HTMLElement, title: string) => {
  const holds = (el: Element) => el.textContent?.includes(title) && /ct-[a-z0-9]+/.test(el.textContent ?? "");
  return [...c.querySelectorAll("div")].filter(holds).find((el) => ![...el.children].some(holds));
};
const marksIn = (el: Element | undefined) => [...(el?.querySelectorAll("[data-tracker]") ?? [])].map((m) => m.getAttribute("data-tracker"));
const glyphOf = (c: HTMLElement, identifier: string) => !![...c.querySelectorAll("a")].find((a) => a.textContent?.includes(identifier))?.querySelector("svg");
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
// Each mount is a fresh page load: the shell adopts the entry URL once per
// document, and keeps the panes of the tabs it has seen.
const freshLoad = () => { (globalThis as any).__codecastTabShellEntry.key = null; (globalThis as any).__codecastMountedTabs.clear(); };
const open = async (path: string) => {
  freshLoad();
  const page = await mountPage(path, { tasks: <TasksPage /> });
  await page.waitFor(() => page.text().includes(OWN) || page.text().includes(HUB) || page.text().includes("No tasks"));
  return page;
};

test("a workspace with no tracker has no Tracker control and its rows are as they were", async () => {
  seed([ownTask(), row("own2", "Own task two")]);
  const page = await open("/tasks");
  try {
    expect(page.text()).toContain(OWN);
    await click(page.container.querySelector('button[title="Filter"]'));
    expect(page.text()).toContain("Priority");
    expect(page.text()).not.toContain("Tracker");
    expect(page.container.querySelector("[data-tracker]")).toBeNull();
    // The Display menu offers no Tracker grouping either.
    await click(page.container.querySelector('button[title="Display options"]'));
    expect(page.text()).toContain("No grouping");
    expect(page.text()).not.toContain("Tracker");
  } finally {
    await page.unmount();
  }
}, 120_000);

test("a mixed list names every row's tracker, codecast's own too", async () => {
  seed([ownTask(), hubTask(), linTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  const page = await open("/tasks");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    expect(marksIn(rowOf(page.container, OWN))).toEqual(["codecast"]);
    expect(glyphOf(page.container, "acme/api#12")).toBe(true);
    expect(glyphOf(page.container, "ENG-4")).toBe(true);
    // The synced rows carry their provider's glyph once (IssueLink), not a second mark beside it.
    expect(marksIn(rowOf(page.container, HUB))).toEqual([]);
    // The filter and the grouping are offered.
    await click(page.container.querySelector('button[title="Filter"]'));
    expect(page.text()).toContain("Tracker");
    await click(page.container.querySelector('button[title="Display options"]'));
    expect(page.text()).toContain("Tracker");
  } finally {
    await page.unmount();
  }
}, 120_000);

test("filtered to one tracker the rows drop the mark, and the filter says which", async () => {
  seed([ownTask(), hubTask(), linTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  const page = await open("/tasks?tracker=github");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    expect(page.text()).toContain(HUB);
    expect(page.text()).not.toContain(OWN);
    expect(page.text()).not.toContain(LIN);
    expect(page.container.querySelector("[data-tracker=codecast]")).toBeNull();
    expect(glyphOf(page.container, "acme/api#12")).toBe(false);
    expect(page.container.textContent).toContain("acme/api#12");
    // One tracker picked: the container it can be narrowed to is offered.
    await click(page.container.querySelector('button[title="Add filter"]'));
    expect(page.text()).toContain("Repository");
  } finally {
    await page.unmount();
  }
}, 120_000);

test("rows that happen to share a tracker keep their mark, because nothing else names it", async () => {
  seed([hubTask()], [source("src_hub", "github", "github_repo", "acme/api"), source("src_lin", "linear", "linear_team", "ENG")]);
  const page = await open("/tasks");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    expect(glyphOf(page.container, "acme/api#12")).toBe(true);
  } finally {
    await page.unmount();
  }
}, 120_000);

test("several trackers can be picked, and one narrows to its repository", async () => {
  const other = row("hub2", "Second repo issue", { provider: "github", identifier: "acme/web#3", repo: "acme/web" });
  seed([ownTask(), hubTask(), other, linTask()], [source("src_hub", "github", "github_repo", "acme/api"), source("src_web", "github", "github_repo", "acme/web")]);
  let page = await open("/tasks?tracker=codecast,linear");
  try {
    expect(page.text()).toContain(OWN);
    expect(page.text()).toContain(LIN);
    expect(page.text()).not.toContain(HUB);
    // Two trackers still mix: every row names its own.
    expect(marksIn(rowOf(page.container, OWN))).toEqual(["codecast"]);
  } finally {
    await page.unmount();
  }
  page = await open("/tasks?tracker=github&tracker_scope=acme/web");
  try {
    await page.waitFor(() => page.text().includes("Second repo issue"));
    expect(page.text()).toContain("Second repo issue");
    expect(page.text()).not.toContain(HUB);
  } finally {
    await page.unmount();
  }
}, 120_000);

test("grouped by tracker the list has a header per tracker and no row marks", async () => {
  seed([ownTask(), hubTask(), linTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  const page = await open("/tasks?group=tracker");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    const text = page.text();
    expect(text.indexOf("codecast")).toBeGreaterThan(-1);
    expect(text.indexOf("GitHub")).toBeGreaterThan(-1);
    expect(text.indexOf("Linear")).toBeGreaterThan(-1);
    expect(text.indexOf("GitHub")).toBeLessThan(text.indexOf("Linear"));
    expect(glyphOf(page.container, "ENG-4")).toBe(false);
    expect(page.container.querySelector("[data-list-item] [data-tracker=codecast]")).toBeNull();
  } finally {
    await page.unmount();
  }
}, 120_000);

test("the board grouped by tracker has a lane per tracker", async () => {
  seed([ownTask(), hubTask(), linTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  const page = await open("/tasks?view=kanban&group=tracker&status=all");
  try {
    await page.waitFor(() => page.container.querySelectorAll("section[aria-label]").length > 0);
    const lanes = [...page.container.querySelectorAll("section[aria-label]")].map((s) => s.getAttribute("aria-label"));
    expect(lanes).toEqual(["codecast", "GitHub", "Linear"]);
    const lane = (name: string) => page.container.querySelector(`section[aria-label="${name}"]`)!;
    expect(lane("GitHub").textContent).toContain(HUB);
    expect(lane("GitHub").textContent).not.toContain(OWN);
    // Only codecast's own lane starts a task.
    expect(lane("codecast").querySelector('button[aria-label="Add task"]')).not.toBeNull();
    expect(lane("GitHub").querySelector('button[aria-label="Add task"]')).toBeNull();
  } finally {
    await page.unmount();
  }
}, 120_000);

test("a board filtered to other trackers offers no Add task, since the new task would not show", async () => {
  seed([ownTask(), hubTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  for (const [tracker, offered] of [["github", false], ["codecast,github", true]] as const) {
    const page = await open(`/tasks?view=kanban&status=all&tracker=${tracker}`);
    try {
      await page.waitFor(() => page.text().includes(HUB));
      expect(!!page.container.querySelector('button[aria-label="Add task"]')).toBe(offered);
    } finally {
      await page.unmount();
    }
  }
}, 120_000);

test("a saved view that names a tracker the workspace no longer uses opens, shows its filter and clears", async () => {
  seed([ownTask()], [], { tracker: "linear" });
  freshLoad();
  const page = await mountPage("/tasks", { tasks: <TasksPage /> });
  try {
    await page.waitFor(() => page.text().includes("Linear"));
    // The filter is on (the list is empty of it) and the chip names it.
    expect(page.text()).toContain("Linear");
    expect(page.text()).not.toContain(OWN);
    const clear = [...page.container.querySelectorAll("button")].find((b) => /clear/i.test(b.textContent ?? "") || /clear/i.test(b.title));
    expect(clear).toBeDefined();
    await click(clear);
    await page.waitFor(() => page.text().includes(OWN));
    expect(page.text()).toContain(OWN);
    expect(useInboxStore.getState().clientState.ui?.task_view?.tracker).toBeFalsy();
  } finally {
    await page.unmount();
  }
}, 120_000);

test("another workspace's synced rows do not make this workspace offer their tracker", async () => {
  const foreign = row("hubx", "Foreign issue", { provider: "github", identifier: "x/y#1", repo: "x/y" }, { team_id: fixtureId("otherteam"), workspace: `team:${fixtureId("otherteam")}` });
  seed([ownTask(), foreign]);
  const page = await open("/tasks");
  try {
    await click(page.container.querySelector('button[title="Filter"]'));
    expect(page.text()).not.toContain("Tracker");
  } finally {
    await page.unmount();
  }
}, 120_000);

const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

test("a saved view keeps the tracker, its container and the grouping, and opens as it was saved", async () => {
  seed([ownTask(), hubTask(), linTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  useInboxStore.setState({ savedViews: {} } as any);
  let page = await open("/tasks?tracker=github&tracker_scope=acme/api&group=tracker");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    await click([...page.container.querySelectorAll("button")].find((b) => b.title === "Save current view as a shortcut"));
    await typeInto(page.container.querySelector<HTMLInputElement>('input[placeholder="View name..."]')!, "Hub issues");
    await act(async () => { page.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  } finally {
    await page.unmount();
  }
  const saved = Object.values(useInboxStore.getState().savedViews as Record<string, any>).find((v) => v.name === "Hub issues");
  expect(saved?.page).toBe("tasks");
  expect(saved?.prefs).toMatchObject({ tracker: "github", tracker_scope: "acme/api", group: "tracker" });

  // Opened from the rail the way Sidebar opens it: its prefs become the list's.
  seed([ownTask(), hubTask(), linTask()], [source("src_hub", "github", "github_repo", "acme/api")], { ...saved.prefs, view_id: saved._id });
  page = await open("/tasks");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    expect(page.text()).toContain(HUB);
    expect(page.text()).not.toContain(OWN);
    expect(page.text()).not.toContain(LIN);
  } finally {
    await page.unmount();
  }
}, 120_000);

test("a switch of workspace keeps the saved tracker and drops its place, a reopen in the same workspace keeps both", async () => {
  const saved = { tracker: "github", tracker_scope: "acme/api" };
  seed([ownTask(), hubTask()], [source("src_hub", "github", "github_repo", "acme/api")], saved);
  const view = () => useInboxStore.getState().clientState.ui?.task_view;
  let page = await open("/tasks");
  try {
    await page.waitFor(() => page.text().includes(HUB));
  } finally {
    await page.unmount();
  }
  expect(view()).toMatchObject(saved);

  // The same workspace again, a fresh load: nothing is dropped.
  page = await open("/tasks");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    expect(view()).toMatchObject(saved);
    // The viewer opens Personal: the repository belongs to the team they left.
    await act(async () => { useInboxStore.getState().updateClientUI({ active_team_id: undefined } as any); });
    await page.waitFor(() => !view()?.tracker_scope);
    expect(view()?.tracker_scope).toBeFalsy();
    expect(view()?.tracker).toBe("github");
  } finally {
    await page.unmount();
    await act(async () => { useInboxStore.getState().updateClientUI({ active_team_id: TEAM_ID } as any); });
  }
}, 120_000);

test("a saved view from before trackers opens as it did", async () => {
  seed([ownTask(), hubTask()], [source("src_hub", "github", "github_repo", "acme/api")], { status: "all", group: "status", priority: "medium", view_id: "old" });
  const page = await open("/tasks");
  try {
    await page.waitFor(() => page.text().includes(HUB));
    expect(page.text()).toContain(OWN);
    expect(page.text()).toContain(HUB);
    // No tracker chip: the filter is unset.
    expect(page.container.querySelector('button[title="Edit Tracker"]')).toBeNull();
  } finally {
    await page.unmount();
  }
}, 120_000);

test("a project's own list offers a tracker only where its rows use one, whatever other projects sync", async () => {
  const mine = (tag: string, title: string) => row(tag, title, undefined, { project_id: "proj1" });
  seed([mine("pown", "Project own task"), hubTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  const { MemoryRouter } = await import("react-router");
  const page = await mountSurface(<MemoryRouter initialEntries={["/projects/proj1"]}><TaskListContent projectId="proj1" /></MemoryRouter>);
  try {
    await page.waitFor(() => page.text().includes("Project own task"));
    expect(page.text()).toContain("Project own task");
    expect(page.text()).not.toContain(HUB);
    await click(page.container.querySelector('button[title="Filter"]'));
    expect(page.text()).toContain("Priority");
    expect(page.text()).not.toContain("Tracker");
  } finally {
    await page.unmount();
  }
}, 120_000);

test("the pills' counts follow the tracker, the Huddles pill too", async () => {
  const call = (tag: string, title: string, external?: Record<string, unknown>) => row(tag, title, external, { from_call: fixtureId("call1") });
  seed([call("cown", "Call follow-up"), call("chub", "Call issue", { provider: "github", identifier: "acme/api#40", repo: "acme/api" }), hubTask(), ownTask()], [source("src_hub", "github", "github_repo", "acme/api")]);
  let page = await open("/tasks");
  try {
    expect(page.text()).toContain("Huddles2");
    expect(page.text()).toContain("All4");
  } finally {
    await page.unmount();
  }
  page = await open("/tasks?tracker=github");
  try {
    await page.waitFor(() => page.text().includes("Huddles1"));
    expect(page.text()).toContain("Huddles1");
    expect(page.text()).toContain("All2");
  } finally {
    await page.unmount();
  }
}, 120_000);

test("an empty workspace's board grouped by tracker shows its columns", async () => {
  seed([]);
  const page = await open("/tasks?view=kanban&group=tracker&status=all");
  try {
    expect(page.text()).toContain("No tasks");
    expect(page.container.querySelector('button[aria-label="Add task"]')).not.toBeNull();
  } finally {
    await page.unmount();
  }
}, 120_000);

test("the stamps a webhook and a sync leave on a source redraw no reader of the sources", async () => {
  const src = source("src_hub", "github", "github_repo", "acme/api");
  seed([], [src]);
  let renders = 0;
  // Only the reader itself: the whole page also draws for reasons of its own.
  const Reader = () => {
    renders++;
    return <>{useTrackerSources().map((s) => s.name).join()}</>;
  };
  const page = await mountSurface(<Reader />);
  try {
    await page.waitFor(() => page.text().includes("acme/api"));
    // The store tells its readers in batches, so a render may come a moment after the write.
    const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 1000)); });
    await settle();
    const stamp = (over: Record<string, unknown>) => act(async () => {
      useInboxStore.getState().syncTable("issueSyncSources", [{ ...src, ...over }] as any);
      await new Promise((done) => setTimeout(done, 5));
    });
    renders = 0;
    for (let i = 1; i <= 10; i++) await stamp({ last_webhook_at: now + i, last_synced_at: now + i, updated_at: now + i });
    await settle();
    expect((useInboxStore.getState().issueSyncSources as any)[src._id].last_webhook_at).toBe(now + 10);
    expect(renders).toBe(0);
    // The name is what the place filter lists, so it does redraw, once.
    await stamp({ name: "acme/renamed", updated_at: now + 99 });
    await page.waitFor(() => page.text().includes("acme/renamed"));
    await settle();
    expect(renders).toBe(1);
  } finally {
    await page.unmount();
  }
}, 120_000);

test("ten stamps on a source do not redraw the list or the board ten times", async () => {
  const { MemoryRouter } = await import("react-router");
  const src = source("src_hub", "github", "github_repo", "acme/api");
  for (const view of ["", "&view=kanban&group=tracker"]) {
    seed([ownTask(), hubTask(), linTask()], [src]);
    let commits = 0;
    const page = await mountSurface(
      <MemoryRouter initialEntries={[`/tasks?status=all${view}`]}>
        <React.Profiler id="tasks" onRender={() => { commits++; }}><TaskListContent /></React.Profiler>
      </MemoryRouter>,
    );
    try {
      await page.waitFor(() => page.text().includes(HUB));
      commits = 0;
      // Far enough apart that the store tells its readers about each one.
      for (let i = 1; i <= 10; i++) {
        await act(async () => {
          useInboxStore.getState().syncTable("issueSyncSources", [{ ...src, last_webhook_at: now + i, last_synced_at: now + i, updated_at: now + i }] as any);
          await new Promise((done) => setTimeout(done, 60));
        });
      }
      // The page draws now and then for reasons of its own, so this counts fewer than the stamps, not none.
      expect(commits).toBeLessThan(5);
    } finally {
      await page.unmount();
    }
  }
}, 120_000);

test("a mixed tracker's place filter is not a second Source, and a removed project has no raw id", async () => {
  const gone = "0b1c2d3e-aaaa-bbbb-cccc-0123456789ab";
  seed([ownTask(), linTask()], []);
  const page = await open(`/tasks?status=all&tracker=linear&tracker_scope=${gone}`);
  try {
    await page.waitFor(() => page.text().includes("Removed project"));
    expect(page.container.querySelector('button[title="Edit Place"]')).not.toBeNull();
    expect(page.text()).not.toContain(gone);
  } finally {
    await page.unmount();
  }
}, 120_000);
