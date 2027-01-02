// The org's session figures are read on a clock, and the org itself stays live: the full tree, a scope's summary and
// feed, a role's brief and its loaded session pages each ask, let the subscription go and ask again, while the roles feed beside the tree is held.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

const answers: Record<string, unknown> = {};
/** What each mounted hook last asked for. */
const held = new Map<object, string[]>();
const asking = () => [...held.values()].flat().sort();
const React = await import("react");
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, { query: any; args: any }>) => {
    const me = React.useRef({}).current;
    const mine = Object.entries(queries).map(([k, q]) => [k, getFunctionName(q.query)] as const).filter(([, name]) => name.startsWith("org:"));
    held.set(me, mine.map(([, name]) => name));
    React.useEffect(() => () => { held.delete(me); }, [me]);
    return Object.fromEntries(mine.map(([k, name]) => { const a = answers[name]; return [k, typeof a === "function" ? a(queries[k]!) : a]; }));
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { ORG_FIGURES_EVERY_MS, useSyncOrgTree } = await import("../useSyncOrgTree");
const { useRoleBrief, useScopeSummary } = await import("../useScopeQueries");
const { useScopeFeedStream } = await import("../useScopeFeedStream");
const { useOrgSessionsUnder } = await import("../useOrgSessionsUnder");
const { useInboxStore } = await import("../../store/inboxStore");
const { ORG_INTENT_TTL_MS } = await import("../../store/orgSlice");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const workspace = { kind: "user", id: "u1", name: "Me" };
const role = (name: string, more = {}) => ({ _id: "r1", short_id: "or-1", handle: "growth", name, standing: null, ...more });
const tree = (name: string, total: number) => ({ workspace, people: [], anchors: [], roles: [role(name, { sessions: [], total, counts: {} })], generated_at: total });
const roles = (name: string) => ({ workspace, people: [], anchors: [], roles: [role(name)], roles_only: true, generated_at: 1 });
let root: Root;
let drawn: any;

function Page() {
  const t = useSyncOrgTree();
  const seat = t.tree?.roles[0];
  drawn = { ready: t.ready, name: seat?.name, total: seat?.total, open: useScopeSummary({ role_id: "r1" }).data?.tasks.open, line: useRoleBrief("r1").data?.narrative };
  return null;
}
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
/** The store wakes its readers on a timer of its own. */
const WAKE = 50;
const draw = async () => { await act(async () => root.render(<Page />)); await pass(WAKE); };
const say = (name: string, n: number) => Object.assign(answers, { "org:tree": tree(name, n), "org:roles": roles(name), "org:scopeSummary": { tasks: { open: n } }, "org:brief": { narrative: `line ${n}` } });

beforeEach(() => {
  jest.useFakeTimers();
  held.clear();
  useInboxStore.setState({ orgTree: null, orgTreeServer: null, orgIntents: [], orgScope: null, queryAnswers: {}, currentUser: { _id: "u1" } } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("the figures rest between reads, and only the roles feed is held", async () => {
  say("Growth", 1);
  await draw();
  expect(drawn).toEqual({ ready: true, name: "Growth", total: 1, open: 1, line: "line 1" });
  expect(asking()).toEqual(["org:roles"]);
  say("Growth", 2);
  await pass(ORG_FIGURES_EVERY_MS - 1_000);
  expect(drawn).toMatchObject({ total: 1, open: 1, line: "line 1" });
  await pass(1_000);
  await pass(WAKE);
  expect(drawn).toEqual({ ready: true, name: "Growth", total: 2, open: 2, line: "line 2" });
  expect(asking()).toEqual(["org:roles"]);
});

test("a change to the org shows at once and keeps the figures in hand", async () => {
  say("Growth", 3);
  await draw();
  answers["org:roles"] = roles("Marketing");
  await draw();
  expect(drawn).toMatchObject({ name: "Marketing", total: 3 });
});

/** One loaded page of the Sessions tab. */
const useUnder = (cursor?: string) => useOrgSessionsUnder({ parent: { kind: "role", role_id: "r1" }, ...(cursor ? { cursor } : {}), limit: 50 }).data?.sessions.map((s) => s.title);
/** The Overview's feed as ScopeFeed mounts it, and two loaded pages of the Sessions tab. */
function Lists() {
  const feed = useScopeFeedStream({ role_id: "r1" });
  drawn = { feed: feed.rows.map((r) => r.title), more: feed.loadMore, first: useUnder(), second: useUnder("50") };
  return feed.loaders;
}
/** Two pages of each list, every row stamped with the read it came from. */
const sayLists = (n: number) => Object.assign(answers, {
  "org:scopeFeed": ({ args }: any) => pageOf(`feed ${args.cursor ?? "0"}`, n, args.cursor ? undefined : "40", "rows"),
  "org:sessionsUnder": ({ args }: any) => pageOf(`under ${args.cursor ?? "0"}`, n, args.cursor ? undefined : "50", "sessions"),
});
/** One object per page and read, as the client hands the same answer to every render. */
const pagesMade = new Map<string, unknown>();
function pageOf(id: string, n: number, next_cursor: string | undefined, rows: string) {
  const key = `${id}|${n}`;
  if (!pagesMade.has(key)) pagesMade.set(key, { [rows]: [{ kind: "session", id, title: `${id} read ${n}`, updated_at: n }], next_cursor });
  return pagesMade.get(key);
}

test("the Overview's feed and every loaded page let go between reads, and all read again", async () => {
  sayLists(1);
  await act(async () => root.render(<Lists />));
  await pass(WAKE);
  await act(async () => drawn.more());
  await pass(WAKE);
  expect(drawn).toMatchObject({ feed: ["feed 0 read 1", "feed 40 read 1"], first: ["under 0 read 1"], second: ["under 50 read 1"] });
  expect(asking()).toEqual([]);
  sayLists(2);
  await pass(ORG_FIGURES_EVERY_MS + 2 * WAKE);
  await pass(WAKE);
  expect(drawn).toMatchObject({ feed: ["feed 0 read 2", "feed 40 read 2"], first: ["under 0 read 2"], second: ["under 50 read 2"] });
  expect(asking()).toEqual([]);
});

test("an edit's echo arrives well before the edit is given up", () => {
  expect(ORG_FIGURES_EVERY_MS).toBeLessThanOrEqual(ORG_INTENT_TTL_MS / 2);
});
