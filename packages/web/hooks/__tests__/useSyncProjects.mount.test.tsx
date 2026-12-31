// The inbox lists sessions of every workspace, so its project filter can name a
// project of a workspace that is not open. That project's row has to be in the
// store then: its name, the folder a new session starts in and the workspace
// check that files it all read the row.
// Run: bun test hooks/__tests__/useSyncProjects.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { indexedDB } from "fake-indexeddb";
import { getFunctionName } from "convex/server";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  indexedDB,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const ME = "u".repeat(32);
const OPEN = "t".repeat(32);
const OTHER = "o".repeat(32);
const project = (id: string, title: string, team: string | null, path: string) =>
  ({ _id: id.repeat(32), title, workspace: team ? `team:${team}` : `user:${ME}`, ...(team ? { team_id: team } : {}), project_path: path });
const opened = project("b", "Open team", OPEN, "/Users/me/src/open");
const mine = project("a", "Home & Errands", null, "/Users/me/.claude");
const elsewhere = project("c", "Market agents", OTHER, "/Users/them/src/other");
const REFUSED = "d".repeat(32);

// The server: the open team's list, and by id only what the viewer may read.
let byId: any[] = [];
let asks: string[][] = [];
const answers = new Map<string, any[]>();
const convex = { ...(await import("convex/react")) };
const client = { query: async () => [opened] };
mock.module("convex/react", () => ({
  ...convex,
  useConvex: () => client,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
  useQueries: (queries: Record<string, { query: any; args: any }>) => {
    const out: Record<string, any> = {};
    for (const [k, q] of Object.entries(queries)) {
      if (getFunctionName(q.query) !== "projects:webGetByIds") continue;
      const key = q.args.ids.join();
      if (!answers.has(key)) {
        asks.push(q.args.ids);
        answers.set(key, byId.filter((p) => q.args.ids.includes(p._id)));
      }
      out[k] = answers.get(key);
    }
    return out;
  },
}));

const { createRoot } = await import("react-dom/client");
const { filteredProjectPath, useInboxStore } = await import("../../store/inboxStore");
const { settingsDataKey } = await import("../../lib/settingsData");
const { resetBootstrapFloors } = await import("../useBootstrapCollection");
const { missingNamedProjects, useSyncProjects } = await import("../useSyncProjects");
const st = () => useInboxStore.getState() as any;
const createSession = st().createSession;

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
function Rail() { useSyncProjects(); return null; }
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function mount() {
  root = createRoot(host);
  await act(() => root!.render(<Rail />));
  await settle();
}
const filterTo = async (id: string) => { await act(() => st().setChipFilter([], [{ id: `pj:${id}`, path: null, exclude: false }])); await settle(); };
/** What a session started now, in `folder`, asks the server for. */
async function start(folder: string) {
  let sent: any;
  useInboxStore.setState({ createSession: async (o: any) => { sent = o; return ""; } } as any);
  let stubId = "";
  await act(() => { ({ stubId } = st().beginOptimisticSession({ agentType: "claude_code", projectPath: folder, gitRoot: folder, deferCreate: true, inheritFilter: { openedOn: folder }, create: async () => "" })); });
  await act(async () => { await st().createSessionFromStub(stubId); });
  await settle();
  return sent;
}

beforeEach(() => {
  asks = [];
  answers.clear();
  byId = [mine, elsewhere];
  resetBootstrapFloors();
  useInboxStore.setState({
    clientStateInitialized: true, clientState: { ui: { active_team_id: OPEN } },
    currentUser: { _id: ME }, projects: {}, sessions: {}, conversations: {}, recentProjects: [],
    syncLogScopeStamps: { [`user:${ME}`]: 1, [`team:${OPEN}`]: 1 },
    machineRoster: [{ device_id: "mac", local_project_roots: ["/Users/me/.claude", "/Users/me/src/open", "/Users/me/src/other"] }],
    settingsData: { [settingsDataKey("directoryMappings", ME)!]: { value: [
      { path_prefix: "/Users/me/src/open", team_id: OPEN, auto_share: true },
      { path_prefix: "/Users/me/src/other", team_id: OTHER, auto_share: true },
    ] } },
  } as any);
});
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
  st().setChipFilter([], []);
  useInboxStore.setState({ createSession } as any);
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

for (const [whose, p, folder] of [["another team's", elsewhere, "/Users/me/src/other"], ["a personal", mine, "/Users/me/.claude"]] as const) {
  test(`cold store, one team open: a session started under ${whose} project's filter is filed there`, async () => {
    await mount();
    expect(st().projects[opened._id]?.title).toBe("Open team");
    expect(asks).toEqual([]);

    await filterTo(p._id);
    expect(asks).toEqual([[p._id]]);
    expect(st().projects[p._id]?.title).toBe(p.title);
    expect(filteredProjectPath(st())).toBe(folder);
    expect(await start(folder)).toMatchObject({ project_id: p._id, project_path: folder });
    // The folder still decides the workspace.
    expect((await start("/Users/me/src/open")).project_id).toBeUndefined();
    expect(st().projects[opened._id]).toBeDefined();
  });
}

test("a project the viewer may not read, or that is gone, is asked for once and files nothing", async () => {
  await mount();
  await filterTo(REFUSED);
  expect(asks).toEqual([[REFUSED]]);
  expect(st().projects[REFUSED]).toBeUndefined();
  expect(filteredProjectPath(st())).toBeUndefined();
  expect((await start("/Users/me/.claude")).project_id).toBeUndefined();
  await act(() => useInboxStore.setState({ recentProjects: [{ path: "/Users/me/x" }] } as any));
  expect(asks).toHaveLength(1);
});

test("a held session's project has its name before it is picked, and a heartbeat asks for nothing", async () => {
  const row = { _id: "s".repeat(32), project_id: elsewhere._id, updated_at: 1 };
  useInboxStore.setState({ sessions: { [row._id]: row } } as any);
  await mount();
  expect(st().projects[elsewhere._id]?.title).toBe("Market agents");
  await act(() => useInboxStore.setState({ sessions: { [row._id]: { ...row, updated_at: 2 } } } as any));
  expect(asks).toEqual([[elsewhere._id]]);
});

test("the filter's project is asked for first, and an unsaved project never", () => {
  const ids = Array.from({ length: 320 }, (_, i) => `k${String(i).padStart(31, "0")}`);
  const sessions = Object.fromEntries([...ids, "draft-project"].map((id, i) => [`s${i}`, { _id: `s${i}`, project_id: id }]));
  const asked = missingNamedProjects({ sessions, projects: {}, activeProjectFilter: `pj:${mine._id}` } as any).split(",");
  expect(asked).toHaveLength(300);
  expect(asked[0]).toBe(mine._id);
  expect(asked).not.toContain("draft-project");
});
