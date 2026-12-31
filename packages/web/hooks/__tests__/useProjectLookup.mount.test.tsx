// A new session opened the moment the inbox is filtered to a project this window
// has never held: it must not start in some other folder while the project is
// looked up. It opens on no folder, which holds Send, until the server answers.
// Run: bun test hooks/__tests__/useProjectLookup.mount.test.tsx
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
const project = { _id: "c".repeat(32), title: "Market agents", workspace: `team:${TEAM}`, team_id: TEAM, project_path: "/Users/them/src/theirs" };
const OTHER = "d".repeat(32);
const HERE = "/Users/me/src/usual";
const THERE = "/Users/me/src/theirs";

// The server answers when the test says.
let asks: Array<{ ids: string[]; answer: (rows: any[]) => void; fail: (e: Error) => void }> = [];
mock.module("convex/browser", () => ({
  ConvexHttpClient: class {
    setAuth() {}
    query(_q: unknown, args: { ids: string[] }) { return new Promise((answer, fail) => { asks.push({ ids: args.ids, answer, fail }); }); }
  },
}));
const convex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convex, useConvex: () => ({ url: "https://server.test" }) }));
const auth = { ...(await import("@convex-dev/auth/react")) };
mock.module("@convex-dev/auth/react", () => ({ ...auth, useAuthToken: () => "token" }));
mock.module("../../components/simple/usePlanFigures", () => ({ useAllowanceOut: () => null }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { settingsDataKey } = await import("../../lib/settingsData");
const { useSendHold } = await import("../useSendHold");
const st = () => useInboxStore.getState() as any;
const real = { createSession: st().createSession };

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
let held: string | null = null;
let sent: any[] = [];
function Composer({ id, folderApplies }: { id: string; folderApplies: boolean }) {
  held = useSendHold(false, id, folderApplies).sendHeldReason;
  return null;
}
/** Ctrl+N with nothing chosen, and its composer on screen. */
async function open({ folderApplies = true } = {}): Promise<{ id: string; send: () => Promise<any> }> {
  let id = "";
  let materialize: () => Promise<string>;
  await act(() => { ({ stubId: id, materialize } = st().beginOptimisticSession({
    agentType: "claude_code", projectPath: HERE, gitRoot: HERE, deferCreate: true, reuse: true, inheritFilter: { openedOn: HERE },
    create: (stubId: string) => st().createSessionFromStub(stubId, { agentType: "claude_code", projectPath: HERE, gitRoot: HERE }),
  })); });
  root = createRoot(host);
  await act(() => root!.render(<Composer id={id} folderApplies={folderApplies} />));
  return { id, send: async () => { await act(async () => { await materialize(); }); return sent.at(-1); } };
}
// The store tells its readers in batches, a few ms after the row lands.
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
const answer = async (i: number, rows: any[]) => { await act(async () => { asks[i]!.answer(rows); }); await tick(); };
const filter = (...terms: Array<{ id: string; exclude?: boolean }>) => act(() => st().setChipFilter([], terms.map((t) => ({ path: null, exclude: false, ...t }))));
const folder = (id: string) => st().sessions[id].project_path;

beforeEach(async () => {
  asks = []; sent = []; held = null;
  useInboxStore.setState({
    createSession: async (o: any) => { sent.push(o); return ""; },
    currentUser: { _id: ME }, projects: {}, sessions: {}, conversations: {}, recentProjects: [], pendingSessionCreates: {},
    machineRoster: [{ device_id: "mac", local_project_roots: [HERE, THERE] }],
    settingsData: { [settingsDataKey("directoryMappings", ME)!]: { value: [{ path_prefix: THERE, team_id: TEAM, auto_share: true }] } },
  } as any);
  await filter({ id: `pj:${project._id}` });
});
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
  await filter();
});
afterAll(() => { useInboxStore.setState(real as any); closeDomWindow(dom); restoreGlobals(); });

test("opened before the project is known: Send is held, then the session starts in its folder and is filed there", async () => {
  const s = await open();
  expect(folder(s.id)).toBeUndefined();
  expect(held).toBe("Finding the project's folder");
  expect(asks.map((a) => a.ids)).toEqual([[project._id]]);

  await answer(0, [project]);
  expect(held).toBeNull();
  expect(folder(s.id)).toBe(THERE);
  expect(await s.send()).toMatchObject({ project_id: project._id, project_path: THERE, git_root: THERE });
  expect(asks).toHaveLength(1);
});

test("Ship it, which skips the folder hold, waits for the project too", async () => {
  const s = await open({ folderApplies: false });
  expect(held).toBeNull();
  await act(() => st().setStubFireAndForget(s.id, true));
  expect(held).toBe("Finding the project's folder");
  await answer(0, [project]);
  expect(held).toBeNull();
});

for (const picked of [HERE, "/Users/me/src/mine"]) {
  test(`a folder picked while it is looked up stands (${picked === HERE ? "the usual one" : "another"})`, async () => {
    const s = await open();
    await act(() => st().updateSessionProject(s.id, picked));
    expect(held).toBeNull();
    await answer(0, [project]);
    expect(folder(s.id)).toBe(picked);
    const args = await s.send();
    expect(args).toMatchObject({ project_path: picked, git_root: picked });
    expect(args.project_id).toBeUndefined();
  });
}

test("no such project, or not theirs: the answer opens it on the usual folder, filed nowhere", async () => {
  const s = await open();
  await answer(0, []);
  expect(held).toBeNull();
  expect(folder(s.id)).toBe(HERE);
  expect((await s.send()).project_id).toBeUndefined();
  expect(asks).toHaveLength(1);
});

test("a read that fails guesses nothing: a folder can be picked, and the row still settles it when it comes", async () => {
  const s = await open();
  const warn = console.warn;
  console.warn = () => {};
  await act(async () => { asks[0]!.fail(new Error("offline")); });
  console.warn = warn;
  expect(folder(s.id)).toBeUndefined();
  expect(held).toBe("Finding the project's folder");
  await act(() => st().syncTable("projects", [project], { isDelta: true }));
  await tick();
  expect(held).toBeNull();
  expect(folder(s.id)).toBe(THERE);
});

const unchanged: Array<[string, () => Promise<void>]> = [
  ["a project already held", async () => { await act(() => st().syncTable("projects", [project], { isDelta: true })); }],
  ["no filter", () => filter()],
  ["two projects", () => filter({ id: `pj:${project._id}` }, { id: `pj:${OTHER}` })],
  ["an excluded project", () => filter({ id: `pj:${project._id}`, exclude: true })],
];
for (const [name, set] of unchanged) {
  test(`${name}: opens on its folder at once and asks for nothing`, async () => {
    await set();
    const s = await open();
    expect(folder(s.id)).toBe(HERE);
    expect(held).toBeNull();
    expect(asks).toEqual([]);
  });
}
