// The new-session model menu for Codex and OpenCode on a machine that can start profiles: the
// hook offers the profile rows on a blank session only, reads what the machine can
// start, and a pick stamps the stub. The rows themselves are Claude's
// (claudeProfilePicker.mount.test.tsx).
//
// Run: bun test --timeout 120000 components/__tests__/agentProfilePicker.mount.test.tsx
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./mockInboxStore";

restoreInboxStoreAfterAll();

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../../hooks/useLaunchAgentProfile");

const picks: unknown[][] = [];
const CODEX = { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "work", models: [{ id: "gpt-6-astra", name: "Astra" }] }, { id: "home", models: [] }] };
const OPENCODE = { hash: "o", collected_at: 1, can_launch: true, profiles: [{ id: "go", models: [{ id: "opencode-go/kimi-k3" }] }, { id: "zen", models: [] }] };
const storeState: any = {
  currentUser: { _id: "u1" },
  sessions: {}, conversations: {},
  machineRoster: [
    { device_id: "laptop", codex_profiles: CODEX, opencode_profiles: OPENCODE, agent_profile_looks: { codex: { work: { name: "Work login", color: "blue" } }, opencode: { go: { name: "Go plan", color: "green" } } } },
    { device_id: "codexonly", codex_profiles: CODEX },
  ],
  setConversationCodexProfile: (...a: unknown[]) => { picks.push(a); },
  setConversationOpencodeProfile: (...a: unknown[]) => { picks.push(["opencode", ...a]); },
};
const ROSTER = [...storeState.machineRoster];
const STUB = "stub-1";
const REAL = "a".repeat(32);

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MutationObserver"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  const useInboxStore = Object.assign((selector?: (s: typeof storeState) => unknown) => (selector ? selector(storeState) : storeState), {
    getState: () => storeState, setState() {}, subscribe: () => () => {},
  });
  mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore, isConvexId: (id: string) => /^[a-z0-9]{32}$/.test(id) }));
  mock.module("../../store/mutativeMiddleware", () => ({ DispatchNotWiredError: class extends Error {}, isParkedDispatchError: () => false, isRefusedDispatchError: () => false }));
  ({ createRoot } = await import("react-dom/client"));
  mod = await import("../../hooks/useLaunchAgentProfile");
}, 120_000);

let root: ReturnType<typeof createRoot> | null = null;
let seen: ReturnType<typeof mod.useLaunchAgentProfile>;
beforeEach(() => {
  picks.length = 0;
  if (root) { React.act(() => root!.unmount()); root = null; }
});

function Probe(props: { id: string; agent: string; live: object }) {
  seen = mod.useLaunchAgentProfile(props.id, props.agent, props.live as any);
  return null;
}
function render(id: string, agent: string, live: object) {
  if (!root) root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(Probe, { id, agent, live })));
}

test("a blank Codex session on a machine that can start profiles gets the rows, with looks resolved", () => {
  render(STUB, "codex", { ownerDeviceId: "laptop" });
  expect(seen?.profiles.map((p) => [p.id, p.name, p.color])).toEqual([["work", "Work login", "blue"], ["home", "home", null]]);
  expect([seen?.profile, seen?.model]).toEqual([null, null]);
});

test("the chosen profile and a model its profile lists are read off the stub; one it does not list is not", () => {
  render(STUB, "codex", { ownerDeviceId: "laptop", codexProfile: "work", codexProfileModel: "gpt-6-astra" });
  expect([seen?.profile, seen?.model]).toEqual(["work", "gpt-6-astra"]);
  render(STUB, "codex", { ownerDeviceId: "laptop", codexProfile: "work", codexProfileModel: "other-machine" });
  expect([seen?.profile, seen?.model]).toEqual(["work", null]);
  render(STUB, "codex", { ownerDeviceId: "laptop", codexProfile: "gone" });
  expect([seen?.profile, seen?.model]).toEqual([null, null]);
});

test("a pick stamps the stub", () => {
  render(STUB, "codex", { ownerDeviceId: "laptop" });
  seen!.onPick({ profile: "work", model: "gpt-6-astra" });
  expect(picks).toEqual([[STUB, "work", "gpt-6-astra"]]);
});

test("nothing on another agent, a session the server has, or a machine that cannot start one", () => {
  render(STUB, "claude_code", { ownerDeviceId: "laptop" });
  expect(seen).toBeUndefined();
  render(REAL, "codex", { ownerDeviceId: "laptop" });
  expect(seen).toBeUndefined();
  render(STUB, "codex", { ownerDeviceId: "elsewhere" });
  expect(seen).toBeUndefined();
  storeState.machineRoster = [{ device_id: "laptop", codex_profiles: { ...CODEX, can_launch: undefined } }];
  render(STUB, "codex", { ownerDeviceId: "laptop" });
  expect(seen).toBeUndefined();
  storeState.machineRoster = ROSTER;
});

test("a session the server has on a profile gets a locked, read-only scope that names it", () => {
  render(REAL, "codex", { ownerDeviceId: "laptop", codexProfile: "work", codexProfileModel: "gpt-6-astra" });
  expect([seen?.profile, seen?.model, seen?.locked, seen?.readOnly]).toEqual(["work", "gpt-6-astra", true, true]);
  expect(seen?.profiles.find((p) => p.id === seen?.profile)?.name).toBe("Work login");
  // A profile its machine no longer lists, a machine that cannot start one, and another agent get none.
  render(REAL, "codex", { ownerDeviceId: "laptop", codexProfile: "gone" });
  expect(seen).toBeUndefined();
  render(REAL, "codex", { ownerDeviceId: "elsewhere", codexProfile: "work" });
  expect(seen).toBeUndefined();
  render(REAL, "claude_code", { ownerDeviceId: "laptop", codexProfile: "work" });
  expect(seen).toBeUndefined();
});

test("a locked session someone else runs shows nothing", () => {
  storeState.conversations = { [REAL]: { user_id: "u2" } };
  render(REAL, "codex", { ownerDeviceId: "laptop", codexProfile: "work" });
  expect(seen).toBeUndefined();
  storeState.conversations = {};
});

test("a session someone else runs shows no rows", () => {
  storeState.sessions = { [STUB]: { user_id: "u2" } };
  render(STUB, "codex", { ownerDeviceId: "laptop" });
  expect(seen).toBeUndefined();
  storeState.sessions = {};
});

test("a blank OpenCode session gets its own profiles' rows, never Codex's", () => {
  render(STUB, "opencode", { ownerDeviceId: "laptop" });
  expect(seen?.profiles.map((p) => [p.id, p.name, p.color])).toEqual([["go", "Go plan", "green"], ["zen", "zen", null]]);
  expect([seen?.profile, seen?.model]).toEqual([null, null]);
  render(STUB, "opencode", { ownerDeviceId: "laptop", opencodeProfile: "go", opencodeProfileModel: "opencode-go/kimi-k3" });
  expect([seen?.profile, seen?.model]).toEqual(["go", "opencode-go/kimi-k3"]);
  // A Codex profile id on an OpenCode session names nothing here.
  render(STUB, "opencode", { ownerDeviceId: "laptop", codexProfile: "work" });
  expect(seen?.profile).toBeNull();
});

test("an OpenCode pick stamps the stub through the OpenCode action", () => {
  render(STUB, "opencode", { ownerDeviceId: "laptop" });
  seen!.onPick({ profile: "go", model: "opencode-go/kimi-k3" });
  expect(picks).toEqual([["opencode", STUB, "go", "opencode-go/kimi-k3"]]);
});

test("OpenCode rows show only for the runner, on a machine whose daemon can start them", () => {
  render(STUB, "opencode", { ownerDeviceId: "codexonly" });
  expect(seen).toBeUndefined();
  render(STUB, "opencode", { ownerDeviceId: "elsewhere" });
  expect(seen).toBeUndefined();
  storeState.machineRoster = [{ device_id: "laptop", opencode_profiles: { ...OPENCODE, can_launch: undefined } }];
  render(STUB, "opencode", { ownerDeviceId: "laptop" });
  expect(seen).toBeUndefined();
  storeState.machineRoster = ROSTER;
  storeState.sessions = { [STUB]: { user_id: "u2" } };
  render(STUB, "opencode", { ownerDeviceId: "laptop" });
  expect(seen).toBeUndefined();
  storeState.sessions = {};
});

test("a session the server has on an OpenCode profile gets a locked, read-only scope", () => {
  render(REAL, "opencode", { ownerDeviceId: "laptop", opencodeProfile: "go", opencodeProfileModel: "opencode-go/kimi-k3" });
  expect([seen?.profile, seen?.model, seen?.locked, seen?.readOnly]).toEqual(["go", "opencode-go/kimi-k3", true, true]);
  expect(seen?.profiles.find((p) => p.id === seen?.profile)?.name).toBe("Go plan");
  render(REAL, "opencode", { ownerDeviceId: "laptop", opencodeProfile: "gone" });
  expect(seen).toBeUndefined();
  render(REAL, "opencode", { ownerDeviceId: "codexonly", opencodeProfile: "go" });
  expect(seen).toBeUndefined();
  render(REAL, "opencode", { ownerDeviceId: "laptop" });
  expect(seen).toBeUndefined();
});
