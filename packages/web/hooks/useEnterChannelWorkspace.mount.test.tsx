// Opening a room opens its workspace, once per arrival, and never against a
// switch the reader makes while the room is open.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
let focused = true;
dom.window.document.hasFocus = () => focused;

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../store/inboxStore");
const { flushSyncPublishes } = await import("../store/syncTransaction");
const { TabParamsCtx } = await import("../lib/tabParams");
const { useEnterChannelWorkspace } = await import("./useEnterChannelWorkspace");

const UNION = "u".repeat(32);
const CODECAST = "c".repeat(32);
const STRANGERS = "s".repeat(32);
const room = (id: string, team_id: string) => ({ _id: id, name: id, team_id });
const active = () => useInboxStore.getState().clientState.ui?.active_team_id ?? null;
const pick = (team: string | undefined) => act(async () => useInboxStore.getState().updateClientUI({ active_team_id: team } as any));

const Page = ({ id, m = "" }: { id?: string; m?: string }) => { useEnterChannelWorkspace(id, id && `${id}?m=${m}`); return null; };
let root: ReturnType<typeof createRoot>;
const show = (props: { id?: string; m?: string }, isActive = true) =>
  act(async () => root.render(<TabParamsCtx.Provider value={{ isActive } as any}><Page {...props} /></TabParamsCtx.Provider>));

beforeEach(() => {
  focused = true;
  useInboxStore.setState({
    clientStateInitialized: true,
    clientState: { ui: { active_team_id: CODECAST } },
    currentUser: { _id: "me" },
    teams: [{ _id: UNION, name: "Union" }, { _id: CODECAST, name: "Codecast" }],
    chatChannels: { union: room("union", UNION), dev: room("dev", CODECAST), theirs: room("theirs", STRANGERS) },
  } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("a room of another team opens that team, both ways and from personal", async () => {
  await show({ id: "union" });
  expect(active()).toBe(UNION);
  expect((useInboxStore.getState().currentUser as any).active_team_id).toBe(UNION);
  await show({ id: "dev" });
  expect(active()).toBe(CODECAST);
  await show({});
  await pick(undefined);
  await show({ id: "union" });
  expect(active()).toBe(UNION);
});

test("a switch made with the room open stands, until the next arrival", async () => {
  await show({ id: "union" });
  await pick(CODECAST);
  expect(active()).toBe(CODECAST);
  await show({ id: "union" });
  expect(active()).toBe(CODECAST);
  await show({ id: "union", m: "newer" });
  expect(active()).toBe(UNION);
  await pick(CODECAST);
  await show({ id: "union", m: "newer" }, false);
  expect(active()).toBe(CODECAST);
  await show({ id: "union", m: "newer" }, true);
  expect(active()).toBe(UNION);
});

test("a tab or window the reader is not in moves nothing until they come to it", async () => {
  await show({ id: "union" }, false);
  expect(active()).toBe(CODECAST);
  focused = false;
  await show({ id: "union" }, true);
  expect(active()).toBe(CODECAST);
  focused = true;
  await act(async () => { dom.window.dispatchEvent(new dom.window.Event("focus")); });
  expect(active()).toBe(UNION);
});

test("a room this window learns of late switches when it lands; a team they are not in never does", async () => {
  await show({ id: "late" });
  expect(active()).toBe(CODECAST);
  // The store holds a feed's notifications back to fold a burst into one.
  await act(async () => {
    useInboxStore.getState().syncTable("chatChannels", [room("late", UNION)] as any);
    flushSyncPublishes();
  });
  expect(active()).toBe(UNION);
  await show({ id: "theirs" });
  expect(active()).toBe(UNION);
});
