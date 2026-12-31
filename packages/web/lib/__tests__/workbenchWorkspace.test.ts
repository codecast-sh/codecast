// A layout holds the workspace it was saved in and goes back to it when opened,
// through the switch that moves both the server's pointer and the web's mirror.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { toast } from "sonner";
import { useInboxStore } from "../../store/inboxStore";
import { createWorkspace } from "../../store/workspace";
import { workbenchLanding, workbenchWorkspace } from "../workbenchList";
import { saveCurrentWorkbench, switchToWorkbench, updateCurrentWorkbench } from "../workbenchSwitch";

const UNION = "a".repeat(32), CODECAST = "b".repeat(32), GONE = "c".repeat(32);
const get = () => useInboxStore.getState();
const view = (id: string) => (get().savedViews as any)[id];
const named = (name: string) => Object.values(get().savedViews as Record<string, any>).find((v) => v.name === name)!;
/** The web's mirror and the canonical pointer. */
const active = () => [get().clientState.ui?.active_team_id, (get().currentUser as any)?.active_team_id];
const row = (_id: string, extra: object = {}) => ({ _id, name: _id, page: "workspace", prefs: { path: "/inbox", zen: true, slots: {} }, is_mine: true, created_at: 1, updated_at: 1, ...extra });
const go = (team: string | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ui: { ...s.clientState.ui, active_team_id: team } }, currentUser: { _id: "u1", active_team_id: team } }) as any);
const open = (id: string) => switchToWorkbench(view(id).prefs, { push: () => {} }, "/inbox", id);

beforeEach(() => {
  useInboxStore.setState({
    tabs: [{ id: "t", title: "", path: "/inbox", createdAt: 0 }], activeTabId: "t", workspace: createWorkspace(),
    teams: [{ _id: UNION, name: "Union" }, { _id: CODECAST, name: "Codecast" }], savedViews: {}, clientState: { ui: {} }, currentUser: { _id: "u1" },
  } as any);
});
afterEach(() => {
  const real = useInboxStore.getInitialState();
  useInboxStore.setState({ tabs: [], activeTabId: null, workspace: real.workspace, teams: [], savedViews: {}, clientState: real.clientState, currentUser: real.currentUser, activeWorkbenchId: null } as any);
});

test("a saved layout records its workspace, and opening it from another goes back there", () => {
  go(UNION);
  get().saveWorkbench("U", "/inbox");
  go(undefined);
  get().saveWorkbench("P", "/inbox");
  expect(named("U").prefs.workspace).toBe(UNION);
  expect(named("P").prefs.workspace).toBeNull();
  expect(named("P").team_id).toBeUndefined();

  go(CODECAST);
  open(named("U")._id);
  expect(active()).toEqual([UNION, UNION]);
  open(named("P")._id);
  expect(active()).toEqual([undefined, undefined]);
});

test("updating a layout moves it to the workspace on screen", () => {
  useInboxStore.setState({ savedViews: { v: row("v", { team_id: UNION }) } } as any);
  go(undefined);
  get().updateWorkbench("v", "/inbox");
  expect(workbenchWorkspace(view("v"))).toBeNull();
  go(CODECAST);
  open("v");
  expect(active()).toEqual([undefined, undefined]);
});

test("saving and updating each say the workspace they recorded", () => {
  const said = () => { const t = toast.getHistory().at(-1) as any; return [t.title, t.description]; };
  go(UNION);
  saveCurrentWorkbench("Desk", "/inbox");
  expect(said()).toEqual(['Saved the layout "Desk"', "Opens in Union"]);
  for (const [team, name] of [[CODECAST, "Codecast"], [undefined, "Personal"]] as const) {
    go(team);
    updateCurrentWorkbench(named("Desk"), "/inbox");
    expect(said()).toEqual(['"Desk" now matches the current layout', `Opens in ${name}`]);
    expect(named("Desk").prefs.workspace).toBe(team ?? null);
  }
});

test("a layout from before workspaces were recorded opens in its row's team, or Personal, and restores its arrangement", () => {
  useInboxStore.setState({ savedViews: { team: row("team", { team_id: UNION }), personal: row("personal") } } as any);
  go(CODECAST);
  open("team");
  expect(active()).toEqual([UNION, UNION]);
  expect(get().clientState.ui?.zen_mode).toBe(true);
  open("personal");
  expect(active()).toEqual([undefined, undefined]);
});

test("a layout whose team is gone opens where you are, and moves no pointer", () => {
  useInboxStore.setState({ savedViews: { v: row("v", { team_id: GONE }) } } as any);
  go(CODECAST);
  expect(workbenchLanding(get(), view("v"))).toEqual({ workspace: CODECAST, reachable: false });
  open("v");
  expect(active()).toEqual([CODECAST, CODECAST]);
  expect(get().clientState.ui?.zen_mode).toBe(true);
  expect(get().activeWorkbenchId).toBe("v");
});

test("a shared layout its owner updates from another team moves for the owner, and still opens in the sharing team for teammates", () => {
  useInboxStore.setState({ savedViews: { v: row("v", { team_id: UNION, shared: true }) } } as any);
  go(CODECAST);
  get().updateWorkbench("v", "/inbox");
  expect([view("v").team_id, view("v").shared, view("v").prefs.workspace]).toEqual([UNION, true, CODECAST]);
  go(UNION);
  open("v");
  expect(active()).toEqual([CODECAST, CODECAST]);

  // The same row as a teammate gets it: in both teams, then in Union alone.
  const both = get().teams;
  for (const teams of [both, both.filter((t: any) => t._id === UNION)]) {
    useInboxStore.setState({ teams, savedViews: { v: { ...view("v"), is_mine: false } } } as any);
    go(UNION);
    expect(workbenchLanding(get(), view("v"))).toEqual({ workspace: UNION, reachable: true });
    open("v");
    expect(active()).toEqual([UNION, UNION]);
  }

  // Someone not in Union is moved nowhere, even with the owner's other team open to them.
  useInboxStore.setState({ teams: both.filter((t: any) => t._id === CODECAST) } as any);
  go(CODECAST);
  expect(workbenchLanding(get(), view("v"))).toEqual({ workspace: CODECAST, reachable: false });
  open("v");
  expect(active()).toEqual([CODECAST, CODECAST]);
});

test("a teammate's layout saved in their Personal opens in the team it is shared with", () => {
  go(undefined);
  const theirs = row("v", { is_mine: false, shared: true, team_id: UNION, prefs: { slots: {}, workspace: null } }) as any;
  expect(workbenchLanding(get(), theirs)).toEqual({ workspace: UNION, reachable: true });
});
