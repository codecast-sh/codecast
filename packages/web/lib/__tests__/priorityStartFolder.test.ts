// The folder a priority's Start opens the composer in (lib/priorityStartFolder).
import { expect, test } from "bun:test";
import { startFolderFor, type FolderRule } from "../priorityStartFolder";

const rule = (path_prefix: string, team_id: string | null, auto_share: boolean, extra: Partial<FolderRule> = {}): FolderRule => ({ path_prefix, team_id, auto_share, ...extra });
const RULES = [
  rule("/code/union", "union", true),
  rule("/code/codecast", "codecast", true),
  rule("/code/codecast/secret", null, false, { private: true }),
  rule("/code/cc-docs", "codecast", false),
];

test("an auto-share folder mapped to the priority's team, the most recently used first", () => {
  expect(startFolderFor("team:codecast", RULES, ["/code/union/app", "/code/codecast/web", "/code/codecast/cli"])).toEqual({ path: "/code/codecast/web" });
  expect(startFolderFor("team:codecast", RULES, ["/code/codecast/cli", "/code/codecast/web"])).toEqual({ path: "/code/codecast/cli" });
});

test("with no recent folder under it, the rule's own folder; a private lock inside it never counts", () => {
  expect(startFolderFor("team:codecast", RULES, ["/code/codecast/secret/x"])).toEqual({ path: "/code/codecast" });
});

test("no auto-share folder: one mapped without it, its sharing left as the folder keeps it", () => {
  const rules = RULES.filter((r) => r.path_prefix !== "/code/codecast");
  expect(startFolderFor("team:codecast", rules, ["/code/cc-docs/site"])).toEqual({ path: "/code/cc-docs/site" });
});

test("nothing mapped to the team, a personal priority, or a folder off the person's machines: no choice", () => {
  expect(startFolderFor("team:elsewhere", RULES, ["/code/union/app"])).toBeNull();
  expect(startFolderFor("user:me", RULES, ["/code/codecast/web"])).toBeNull();
  expect(startFolderFor("team:codecast", [], ["/code/codecast/web"])).toBeNull();
  expect(startFolderFor("team:union", RULES, ["/code/union/app"], (p) => !p.startsWith("/code/union"))).toBeNull();
});

test("off the store, a priority the list does not hold reads its workspace off its detail", async () => {
  const { startFolderInStore } = await import("../priorityStartFolder");
  const { settingsDataKey } = await import("../settingsData");
  const st = {
    priorities: {},
    priorityDetails: { p7: { _id: "p7", short_id: "pri-7", base: { workspace: "team:codecast" } } },
    settingsData: { [settingsDataKey("directoryMappings", "me")!]: { value: RULES } },
    currentUser: { _id: "me" },
    recentProjects: [{ path: "/code/codecast/web" }],
    machineRoster: [{ local_project_roots: ["/code"] }],
  };
  expect(startFolderInStore(st as any, "pri-7")).toEqual({ path: "/code/codecast/web" });
  expect(startFolderInStore({ ...st, priorityDetails: {} } as any, "pri-7")).toBeNull();
});

const session = (id: string, at: number, folder?: string) => ({ kind: "session", id, short_id: id, title: id, state: "idle", session_state: "idle", last_active_at: at, mine: true, started_by_viewer: true, ...(folder ? { folder } : {}) });

test("its own folder: the newest of its sessions that carries one on the person's machines", async () => {
  const { priorityOwnFolder } = await import("../priorityStartFolder");
  const items = [session("a", 1, "/code/union"), session("b", 3, "/elsewhere/app"), session("c", 2, "/code/codecast"), session("d", 9), { kind: "task", id: "t", last_active_at: 99 }];
  expect(priorityOwnFolder(items as any)).toEqual({ path: "/elsewhere/app" });
  expect(priorityOwnFolder(items as any, (p) => p.startsWith("/code"))).toEqual({ path: "/code/codecast" });
  expect(priorityOwnFolder([session("d", 9)] as any)).toBeNull();
  expect(priorityOwnFolder(undefined)).toBeNull();
});

test("off the store, its own folder wins over the team's; the detail's full items over the list row's", async () => {
  const { startFolderInStore } = await import("../priorityStartFolder");
  const { settingsDataKey } = await import("../settingsData");
  const st = {
    priorities: { p7: { _id: "p7", short_id: "pri-7", workspace: "team:codecast", items: [session("a", 1, "/code/union")] } },
    priorityDetails: {} as Record<string, unknown>,
    settingsData: { [settingsDataKey("directoryMappings", "me")!]: { value: RULES } },
    currentUser: { _id: "me" },
    recentProjects: [{ path: "/code/codecast/web" }],
    machineRoster: [{ local_project_roots: ["/code"] }],
  };
  expect(startFolderInStore(st as any, "pri-7")).toEqual({ path: "/code/union" });
  const full = { ...st, priorityDetails: { p7: { _id: "p7", short_id: "pri-7", items: [session("b", 5, "/code/cc-docs")] } } };
  expect(startFolderInStore(full as any, "pri-7")).toEqual({ path: "/code/cc-docs" });
  // Its folder is not on the person's machines: the team's folder, as before.
  const away = { ...st, priorities: { p7: { ...st.priorities.p7, items: [session("a", 1, "/other/union")] } } };
  expect(startFolderInStore(away as any, "pri-7")).toEqual({ path: "/code/codecast/web" });
});
