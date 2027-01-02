// Team mode reads its sessions on a clock. An answer names its digest, and the next ask names the one the store holds, so a team
// where nothing changed sends and applies nothing; leaving team scope or switching team asks for the whole of it again.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { unlessHeld } from "@codecast/shared/contracts/inboxSplit";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

/** The board the server holds for each team, and what each ask of the list named. */
let board: Record<string, string[]>;
let asks: any[] = [];
/** The same for the overlay, its epoch, and whether the server still knows the caller. */
let overlayAsks: any[] = [];
let epoch = 1;
let signedIn = true;
const LIST = "conversations:listTeamInboxSessions";
const LIVE = "conversations:teamSessionsLiveness";
const list = ({ activeTeamId, held }: { activeTeamId: string; held?: string }) => unlessHeld({ sessions: board[activeTeamId].map((_id) => ({ _id, title: _id, updated_at: 1 })), hidden_count: 0, truncated: [], team_id: activeTeamId }, held);
const overlay = ({ activeTeamId, held }: { activeTeamId: string; held?: string }) => {
  const still = { liveness: Object.fromEntries(board[activeTeamId].map((_id) => [_id, { agent_status: "idle", bucket: "working" }])) };
  const answer = unlessHeld({ ...still, projection: { v: 1, epoch } }, held, still);
  return "same" in answer ? { ...answer, epoch } : answer;
};
const React = await import("react");
const convexReact = await import("convex/react");
let recoveries = 0;
const client = { query: () => new Promise(() => {}), watchQuery: () => { recoveries++; return { onUpdate: () => () => {}, localQueryResult: () => undefined }; } };
mock.module("convex/react", () => ({
  ...convexReact,
  useConvex: () => client,
  useConvexAuth: () => ({ isAuthenticated: signedIn, isLoading: false }),
  useQueries: (queries: Record<string, { query: any; args: any }>) => {
    const ref = React.useRef<{ key: string; value: unknown }>({ key: "", value: undefined });
    const q = Object.values(queries)[0];
    const name = q ? getFunctionName(q.query) : "";
    const key = q ? name + JSON.stringify(q.args) : "";
    if (ref.current.key !== key) {
      if (name === LIST) asks.push(q.args.held ?? "whole");
      if (name === LIVE) overlayAsks.push(q.args.held ?? "whole");
      ref.current = { key, value: name === LIST ? list(q.args) : name === LIVE ? overlay(q.args) : undefined };
    }
    return q ? { value: ref.current.value } : {};
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { TEAM_INBOX_EVERY_MS, useSyncTeamInboxSessions } = await import("../useSyncTeamInboxSessions");
const { useInboxStore } = await import("../../store/inboxStore");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const id = (c: string) => c.repeat(32);
const [A, B] = [id("a"), id("b")];
const [ONE, TWO, THREE] = [id("1"), id("2"), id("3")];
const shown = () => [...useInboxStore.getState().teamInboxIds].sort();
const look = (ui: Record<string, unknown>) => act(async () => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, ...ui } } })));
const slot = () => useInboxStore.getState().sessionsProjection[`team:${A}`];
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
let root: Root;
function Board() { useSyncTeamInboxSessions(); return null; }

beforeEach(async () => {
  jest.useFakeTimers();
  asks = [];
  overlayAsks = [];
  epoch = 1;
  signedIn = true;
  recoveries = 0;
  board = { [A]: [ONE], [B]: [THREE] };
  useInboxStore.setState({ sessions: {}, sessionsProjection: {}, teamInboxIds: new Set(), currentUser: { _id: "u1" }, syncRole: "host" } as any);
  await look({ inbox_scope: "team", active_team_id: A });
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
  await act(async () => root.render(<Board />));
  await pass(400);
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("a quiet team is asked on the clock for what changed, and nothing else reads it", async () => {
  expect([shown(), asks]).toEqual([[ONE], ["whole"]]);
  const rows = useInboxStore.getState().sessions;
  for (let i = 0; i < 6; i++) await pass(TEAM_INBOX_EVERY_MS);
  expect([asks.length, recoveries]).toEqual([7, 0]);
  expect(asks.slice(1)).not.toContain("whole");
  expect([overlayAsks.length, overlayAsks.lastIndexOf("whole")]).toEqual([7, 0]);
  expect(useInboxStore.getState().sessions).toBe(rows);
  expect(shown()).toEqual([ONE]);
});

test("a teammate's new session shows at the next ask", async () => {
  board[A] = [ONE, TWO];
  await pass(TEAM_INBOX_EVERY_MS - 1_000);
  expect(shown()).toEqual([ONE]);
  await pass(1_000);
  await pass(400);
  expect(shown()).toEqual([ONE, TWO]);
});

test("another team, or team scope left and opened again, asks at once for the whole board", async () => {
  await look({ active_team_id: B });
  await pass(400);
  expect([shown(), asks.at(-1)]).toEqual([[THREE], "whole"]);
  await look({ inbox_scope: "mine" });
  expect(shown()).toEqual([]);
  await look({ inbox_scope: "team" });
  await pass(400);
  expect([shown(), asks.at(-1)]).toEqual([[THREE], "whole"]);
});

test("an unchanged overlay still moves its epoch", async () => {
  const { stamps } = slot();
  expect([slot().epoch, Object.keys(stamps)]).toEqual([1, [ONE]]);
  epoch = 2;
  await pass(TEAM_INBOX_EVERY_MS);
  await pass(400);
  expect([slot().epoch, slot().stamps, overlayAsks.at(-1) === "whole"]).toEqual([2, stamps, false]);
});

test("an answer dropped while the server had lost the caller is asked for again, by both reads", async () => {
  board[A] = [ONE, TWO];
  await pass(TEAM_INBOX_EVERY_MS);
  // Inside the wait before the store takes it in.
  signedIn = false;
  await act(async () => root.render(<Board />));
  await pass(400);
  expect([shown(), Object.keys(slot().stamps)]).toEqual([[ONE], [ONE]]);
  signedIn = true;
  await act(async () => root.render(<Board />));
  await pass(TEAM_INBOX_EVERY_MS);
  await pass(400);
  expect(shown()).toEqual([ONE, TWO]);
  expect(Object.keys(slot().stamps).sort()).toEqual([ONE, TWO]);
});
