import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chipFilterOpts, chipMatchesSession, useInboxStore, type InboxSession } from "../inboxStore";
import { settingsDataKey } from "../../lib/settingsData";

// A session started under a filter down to one project is filed in it, so it
// stays in that list once the server's row lands. Through the real store: the
// stub a composer opens (beginOptimisticSession), the picks made on it, and
// the create it sends (createSessionFromStub).
// Run: bun test store/__tests__/inheritedProject.test.ts

const me = "u".repeat(32);
const app = "a".repeat(32);
const notes = "b".repeat(32);
const teamed = "c".repeat(32);
const bare = "d".repeat(32);
const APP = "/Users/me/src/app";
const TEAM = "/Users/me/src/team";
const OTHER = "/Users/me/src/other";
const st = () => useInboxStore.getState() as any;
const before = { createSession: st().createSession, _dispatch: st()._dispatch };

beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: me }, sessions: {}, conversations: {}, recentProjects: [], pendingSessionCreates: {},
    machineRoster: [{ device_id: "mac", local_project_roots: [APP, TEAM, OTHER] }],
    projects: {
      [app]: { _id: app, title: "App", workspace: `user:${me}`, project_path: APP },
      [notes]: { _id: notes, title: "Notes", workspace: `user:${me}`, project_path: APP }, // shares App's folder
      [teamed]: { _id: teamed, title: "Teamed", workspace: "team:t1", project_path: APP }, // its folder is personal
      [bare]: { _id: bare, title: "Bare", workspace: `user:${me}` },
    },
    settingsData: { [settingsDataKey("directoryMappings", me)!]: { value: [{ path_prefix: TEAM, team_id: "t1", auto_share: true }] } },
  } as any);
  st().setActiveProjectFilter(null, null);
});
afterEach(() => { st().setActiveProjectFilter(null, null); useInboxStore.setState(before as any); });

function open(path = APP, inherit = true): string {
  return st().beginOptimisticSession({
    agentType: "claude_code", projectPath: path, gitRoot: path, deferCreate: true,
    ...(inherit ? { inheritFilter: { openedOn: path } } : {}), create: async () => "",
  }).stubId;
}
async function sent(stubId: string): Promise<any> {
  let opts: any;
  useInboxStore.setState({ createSession: async (o: any) => { opts = o; return ""; } } as any);
  await st().createSessionFromStub(stubId);
  useInboxStore.setState({ createSession: before.createSession } as any);
  return opts;
}

describe("a session started under a project filter", () => {
  test("is created in the project, and its landed row stays in the filtered list", async () => {
    st().setActiveProjectFilter(`pj:${notes}`, null);
    const opts = await sent(open());
    expect(opts).toMatchObject({ project_id: notes, project_path: APP });
    expect(opts.project_default).toBeUndefined();
    const landed = { _id: "e".repeat(32), project_path: APP, git_root: APP, updated_at: 1 } as InboxSession;
    const shown = (row: InboxSession) => {
      useInboxStore.setState({ sessions: { [row._id]: row } } as any);
      return chipMatchesSession(row, chipFilterOpts(st(), {}));
    };
    expect(shown(landed)).toBe(false);
    expect(shown({ ...landed, project_id: opts.project_id })).toBe(true);
  });

  test("the optimistic row carries the project from the send", () => {
    st().setActiveProjectFilter(`pj:${app}`, null);
    const id = open();
    st()._setDispatch(async () => undefined);
    void st().createSessionFromStub(id).catch(() => {});
    expect(st().sessions[id].project_id).toBe(app);
  });

  test("a folder filter, several projects, or an excluded one files nothing", async () => {
    st().setActiveProjectFilter("app", APP);
    expect((await sent(open())).project_id).toBeUndefined();
    st().setActiveProjectFilter(`pj:${app}`, null);
    st().toggleProjectFilterTerm(`pj:${notes}`, null, false);
    expect((await sent(open())).project_id).toBeUndefined();
    st().setActiveProjectFilter(`pj:${app}`, null, true);
    expect((await sent(open())).project_id).toBeUndefined();
  });

  test("a choice made in the composer wins; going back to the project's folder keeps it", async () => {
    st().setActiveProjectFilter(`pj:${app}`, null);
    const id = open();
    st().updateSessionProject(id, OTHER);
    expect((await sent(id)).project_id).toBeUndefined();
    st().updateSessionProject(id, APP);
    expect((await sent(id)).project_id).toBe(app);
    st().setSessionNewProject(id, true);
    const fresh = await sent(id);
    expect(fresh.project_id).toBeUndefined();
    expect(fresh.new_project).toBeDefined();
    st().setSessionNewProject(id, false);
    st().syncRecord("sessions", id, { _linkedObject: { type: "task", id: "task_1" } });
    expect((await sent(id)).project_id).toBeUndefined();
  });

  test("an opener that chose for itself inherits nothing", async () => {
    st().setActiveProjectFilter(`pj:${app}`, null);
    expect((await sent(open(APP, false))).project_id).toBeUndefined();
  });

  test("never crosses workspaces, nor guesses while the folder rules are unknown", async () => {
    st().setActiveProjectFilter(`pj:${teamed}`, null);
    expect((await sent(open(APP))).project_id).toBeUndefined(); // team project, personal folder
    st().setActiveProjectFilter(`pj:${bare}`, null);
    expect((await sent(open(TEAM))).project_id).toBeUndefined(); // personal project, team folder
    expect((await sent(open(OTHER))).project_id).toBe(bare); // no folder of its own: any in its workspace
    useInboxStore.setState({ settingsData: {} } as any);
    expect((await sent(open(OTHER))).project_id).toBeUndefined();
  });

  test("Ctrl+N does not reuse a blank filed elsewhere", () => {
    const blank = { _id: "f".repeat(32), agent_type: "claude_code", project_path: APP, message_count: 0, started_at: Date.now(), updated_at: Date.now(), user_id: me };
    const summon = () => st().beginOptimisticSession({ agentType: "claude_code", projectPath: APP, gitRoot: APP, reuse: true, deferCreate: true, inheritFilter: { openedOn: APP }, create: async () => "" }).stubId;
    useInboxStore.setState({ sessions: { [blank._id]: blank } } as any);
    expect(summon()).toBe(blank._id);
    st().setActiveProjectFilter(`pj:${app}`, null);
    expect(summon()).not.toBe(blank._id);
    useInboxStore.setState({ sessions: { [blank._id]: { ...blank, project_id: app } } } as any);
    expect(summon()).toBe(blank._id);
  });
});
