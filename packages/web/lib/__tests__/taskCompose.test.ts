// lib/taskCompose: Start's caret and the palette's Start agent run open the
// new-session composer bound to the task, in the folder the server would
// start it in.
import { afterEach, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { settingsDataKey } from "../settingsData";
import { openTaskCompose } from "../taskCompose";

const ROSTER = [{ device_id: "mac", local_project_roots: ["/Users/me/code"] }];
const TEAM = "team1";

function capture(state: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  useInboxStore.setState({
    projects: {},
    machineRoster: ROSTER,
    recentProjects: [],
    currentUser: { _id: "me" },
    settingsData: { [settingsDataKey("directoryMappings", "me")!]: { value: [{ path_prefix: "/Users/me/code/teamrepo", team_id: TEAM, auto_share: true }] } },
    ...state,
    openCompose: (...args: unknown[]) => { calls.push(args); },
  } as any);
  return calls;
}

const saved = useInboxStore.getState();
afterEach(() => useInboxStore.setState(saved, true));

test("opens the composer bound to the task, typed with its id, on the agent asked for", () => {
  const calls = capture();
  openTaskCompose({ _id: "t1", short_id: "ct-7", title: "Fix it", status: "open", project_path: "/Users/me/code/app" }, { agentType: "codex" });
  expect(calls).toEqual([["Let's do this task ct-7 ", {
    projectPath: "/Users/me/code/app",
    gitRoot: "/Users/me/code/app",
    agentType: "codex",
    linkedTask: { _id: "t1", short_id: "ct-7", title: "Fix it", status: "open" },
  }]]);
});

test("a folder the task pins off the viewer's machines is not proposed; its team's mapped folder is", () => {
  const calls = capture();
  openTaskCompose({ _id: "t1", short_id: "ct-7", project_path: "/home/teammate/app", team_id: TEAM });
  expect((calls[0][1] as any).projectPath).toBe("/Users/me/code/teamrepo");
});

test("a task pinning nothing outside a team opens where a new session usually opens", () => {
  const calls = capture();
  openTaskCompose({ _id: "t1", short_id: "ct-7" });
  expect(calls[0][1]).toEqual({ linkedTask: { _id: "t1", short_id: "ct-7", title: undefined, status: undefined } });
});
