// A workspace's deploy records are read once per change of their stamp, once
// for the window however many surfaces ask. Held live, every message of any
// session they name ran them again for the same answer.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
});

const TEAM = "jx7team00000000000000000000000001";
const WS = `team:${TEAM}` as const;
let stamp: string | undefined;
let clock = 1;
let status = "running";
let sessions: object[] = [];
let fails = false;
let gate: Promise<void> | undefined; // holds answers back until it settles
const live: string[] = [];
const asked: unknown[] = [];
const convex = {
  query: async (_q: unknown, args: unknown) => {
    asked.push(args);
    if (fails) throw new Error("server");
    const rows = [{ _id: "d1", workspace: WS, target: "web", repository: "o/r", short_id: "dp-1", status, sessions, tasks: [], created_at: 1 }];
    await gate;
    return rows;
  },
};
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => convex }));
const realNoThrow = { ...(await import("../useQueryNoThrow")) };
mock.module("../useQueryNoThrow", () => ({ ...realNoThrow, useQueryNoThrow: (q: any, args: unknown) => {
  if (args !== "skip") live.push(getFunctionName(q));
  return { data: args === "skip" ? undefined : stamp };
} }));
const realClock = { ...(await import("../useCoarseNow")) };
mock.module("../useCoarseNow", () => ({ ...realClock, useCoarseNow: () => clock }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore, clearProtectedInboxMemory } = await import("../../store/inboxStore");
const { useSyncTeamDeployRecords } = await import("../useSyncDeployTargets");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); mock.restore(); });

const ready: boolean[] = [];
const Feeder = ({ n }: { n: number }) => { ready[n] = useSyncTeamDeployRecords(WS).ready; return null; };
const signIn = (id: string) => useInboxStore.setState({ currentUser: { _id: id } } as any);
const row = () => (useInboxStore.getState() as any).teamDeploys.d1;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
function mount(surfaces = 1) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draw = async () => { await act(async () => { root.render(<>{Array.from({ length: surfaces }, (_, n) => <Feeder key={n} n={n} />)}</>); }); await settle(); };
  return { draw, unmount: () => act(async () => root.unmount()) };
}

beforeEach(() => {
  clearProtectedInboxMemory(); // another epoch: nothing read for the last test counts
  useInboxStore.setState({ teamDeploys: {} } as any);
  signIn("u1");
  stamp = undefined; status = "running"; sessions = []; fails = false; gate = undefined;
  asked.length = live.length = ready.length = 0;
});

test("three surfaces share one read, and only a moved stamp or the clock asks again", async () => {
  const page = mount(3);
  await page.draw();
  expect(asked).toEqual([]);
  expect(ready).toEqual([false, false, false]);
  stamp = "a";
  await page.draw();
  expect(asked).toEqual([{ team_id: TEAM }]);
  expect(ready).toEqual([true, true, true]);
  expect(row().status).toBe("running");
  await page.draw();
  expect(asked).toHaveLength(1);

  status = "live"; stamp = "b";
  await page.draw();
  expect(asked).toHaveLength(2);
  expect(row().status).toBe("live");

  clock++;
  await page.draw();
  expect(asked).toHaveLength(3);
  // The list itself is never held live.
  expect(new Set(live)).toEqual(new Set(["deployRefs:recentStamp"]));
  await page.unmount();

  // A surface opened later draws what the window already read.
  const later = mount();
  await later.draw();
  expect(asked).toHaveLength(3);
  expect(ready[0]).toBe(true);
  await later.unmount();
});

test("an empty stamp reads nothing and says the workspace was answered", async () => {
  const page = mount();
  stamp = "";
  await page.draw();
  expect(asked).toEqual([]);
  expect(ready).toEqual([true]);
  await page.unmount();
});

test("an older read that lands late never replaces a newer one", async () => {
  const page = mount();
  let release!: () => void;
  gate = new Promise((r) => { release = r; });
  stamp = "a";
  await page.draw();
  gate = undefined; status = "live"; stamp = "b";
  await page.draw();
  expect(row().status).toBe("live");
  await act(async () => release());
  await settle();
  expect(row().status).toBe("live");
  await page.unmount();
});

test("a read still on its way when the account changes lands nowhere, and the next account reads its own", async () => {
  const page = mount();
  let release!: () => void;
  gate = new Promise((r) => { release = r; });
  stamp = "a";
  await page.draw();
  await act(async () => { clearProtectedInboxMemory(); });
  await act(async () => release());
  await settle();
  expect(row()).toBeUndefined();
  gate = undefined;
  await act(async () => signIn("u2"));
  await settle();
  expect(asked).toHaveLength(2);
  expect(row().status).toBe("running");
  await page.unmount();
});

test("a failed read is tried again, and keeps the rows held", async () => {
  const realTimeout = globalThis.setTimeout;
  const page = mount();
  stamp = "a"; fails = true;
  // The retry's own wait is cut short; every other timer keeps its time.
  (globalThis as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => realTimeout(fn, ms === 15_000 ? 20 : ms, ...rest as []);
  try {
    await page.draw();
    expect(asked).toHaveLength(1);
    expect(ready).toEqual([false]);
    fails = false;
    await act(async () => { await new Promise((r) => realTimeout(r, 60)); });
    await settle();
    expect(asked).toHaveLength(2);
    expect(ready).toEqual([true]);
  } finally {
    globalThis.setTimeout = realTimeout;
    await page.unmount();
  }
});

test("a session closed to the reader leaves the records held, with no deploy changed", async () => {
  const page = mount();
  sessions = [{ conversation_id: "c1", short_id: "c1", title: "Shared fix", user_id: "u2" }];
  stamp = "a";
  await page.draw();
  expect(row().sessions.map((s: any) => s.title)).toEqual(["Shared fix"]);
  sessions = []; stamp = "closed";
  await page.draw();
  expect(row().sessions).toEqual([]);
  await page.unmount();
});
