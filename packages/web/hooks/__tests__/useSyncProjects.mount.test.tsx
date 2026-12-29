// The inbox lists sessions of every workspace, so its project filter can name
// one of the viewer's own projects while a team is open. That project's row has
// to be in the store then: its name, the folder a new session starts in and the
// workspace check that files it all read the row.
// Run: bun test hooks/__tests__/useSyncProjects.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { indexedDB } from "fake-indexeddb";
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
const TEAM = "t".repeat(32);
const mine = { _id: "a".repeat(32), title: "Home & Errands", workspace: `user:${ME}`, project_path: "/Users/me/.claude" };
const teams = { _id: "b".repeat(32), title: "Teamed", workspace: `team:${TEAM}`, team_id: TEAM, project_path: "/Users/me/src/team" };

const asked: any[] = [];
const convex = { ...(await import("convex/react")) };
const client = { query: async (_q: unknown, args: any) => { asked.push(args); return args.workspace === "personal" ? [mine] : [teams]; } };
mock.module("convex/react", () => ({ ...convex, useConvex: () => client }));

const { createRoot } = await import("react-dom/client");
const { filteredProjectPath, useInboxStore } = await import("../../store/inboxStore");
const { settingsDataKey } = await import("../../lib/settingsData");
const { resetBootstrapFloors } = await import("../useBootstrapCollection");
const { useSyncProjects } = await import("../useSyncProjects");
const st = () => useInboxStore.getState() as any;
const createSession = st().createSession;

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
function Rail() { useSyncProjects(); return null; }
async function mount(activeTeam: string | undefined) {
  useInboxStore.setState({ clientStateInitialized: true, clientState: { ui: { active_team_id: activeTeam } } } as any);
  root = createRoot(host);
  await act(() => root!.render(<Rail />));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => {
  asked.length = 0;
  resetBootstrapFloors();
  useInboxStore.setState({
    currentUser: { _id: ME }, projects: {}, sessions: {}, conversations: {}, recentProjects: [],
    syncLogScopeStamps: { [`user:${ME}`]: 1, [`team:${TEAM}`]: 1 },
    machineRoster: [{ device_id: "mac", local_project_roots: ["/Users/me/.claude", "/Users/me/src/team"] }],
    settingsData: { [settingsDataKey("directoryMappings", ME)!]: { value: [{ path_prefix: "/Users/me/src/team", team_id: TEAM, auto_share: true }] } },
  } as any);
});
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
  st().setChipFilter([], []);
  useInboxStore.setState({ createSession } as any);
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("with a team open, a session started under a personal project's filter is filed there", async () => {
  await mount(TEAM);
  expect(st().projects[mine._id]?.title).toBe("Home & Errands");
  expect(st().projects[teams._id]?.title).toBe("Teamed");

  st().setChipFilter([], [{ id: `pj:${mine._id}`, path: null, exclude: false }]);
  const path = filteredProjectPath(st())!;
  expect(path).toBe("/Users/me/.claude");
  let sent: any;
  useInboxStore.setState({ createSession: async (o: any) => { sent = o; return ""; } } as any);
  const { stubId } = st().beginOptimisticSession({ agentType: "claude_code", projectPath: path, gitRoot: path, deferCreate: true, inheritFilter: { openedOn: path }, create: async () => "" });
  await st().createSessionFromStub(stubId);
  expect(sent).toMatchObject({ project_id: mine._id, project_path: "/Users/me/.claude" });

  // The folder still decides the workspace: a team folder takes no personal project.
  st().updateSessionProject(stubId, "/Users/me/src/team");
  await st().createSessionFromStub(stubId);
  expect(sent.project_id).toBeUndefined();
});

test("each list is asked for once, and the personal workspace asks once in all", async () => {
  await mount(TEAM);
  expect(asked).toHaveLength(2);
  await act(() => root!.unmount());
  root = null;
  asked.length = 0;
  resetBootstrapFloors();
  await mount(undefined);
  expect(asked).toEqual([{ workspace: "personal" }]);
});
