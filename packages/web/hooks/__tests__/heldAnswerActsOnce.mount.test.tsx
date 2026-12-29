// Two reads that act once on an answer (the palette freezes its recents, a room
// takes its backlog) wait for the live one: a held answer only paints.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });

let answer: unknown;
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, unknown>) => Object.fromEntries(Object.keys(queries).map((k) => [k, answer])),
}));

const { createRoot } = await import("react-dom/client");
const { api } = await import("@codecast/convex/convex/_generated/api");
const { useInboxStore } = await import("../../store/inboxStore");
const { answerKey } = await import("../../lib/queryAnswers");
const { usePaletteRecents } = await import("../usePaletteRecents");
const { useRoomThreadUnread } = await import("../useRoomThreadUnread");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const hold = (query: any, args: Record<string, unknown>, value: unknown) => {
  const key = answerKey("personal", query, args);
  useInboxStore.setState({ queryAnswers: { [key]: { _id: key, value, _cachedAt: 1 } } } as any);
};
let seen: any;
const Recents = ({ open }: { open: boolean }) => { seen = usePaletteRecents(open); return null; };
const Room = () => { seen = useRoomThreadUnread("room-1"); return null; };
const mount = async (el: React.ReactElement) => {
  const root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
  await act(async () => root.render(el));
  return root;
};

const ME = "m".repeat(32);
const row = (c: string, title: string) => ({ _id: c.repeat(32), session_id: `s-${c}`, title, user_id: ME, agent_type: "claude_code", message_count: 3, started_at: 1, updated_at: 1_790_000_000_000 });
const titles = () => seen.map((r: any) => r.title).sort();

beforeEach(() => {
  answer = undefined;
  useInboxStore.setState({ sessions: {}, conversations: {}, sessionIndex: {}, currentUser: { _id: ME }, queryAnswers: {} } as any);
});

test("the palette paints the held recents, then freezes on the server's own", async () => {
  hold(api.conversations.listRecentSessions, {}, [row("a", "Old title"), row("b", "No longer shared")]);
  const root = await mount(<Recents open />);
  expect(titles()).toEqual(["No longer shared", "Old title"]);
  answer = [row("a", "New title")];
  await act(async () => root.render(<Recents open />));
  expect(titles()).toEqual(["New title"]);
  // Frozen: a later push moves nothing until the next open.
  answer = [row("a", "Later title")];
  await act(async () => root.render(<Recents open />));
  expect(titles()).toEqual(["New title"]);
  await act(async () => root.render(<Recents open={false} />));
  await act(async () => root.render(<Recents open />));
  expect(titles()).toEqual(["Later title"]);
  await act(async () => root.unmount());
});

test("lines written while a room was closed are its backlog, not an arrival", async () => {
  const line = (at: number) => ({ _id: `l${at}`, at, agent: true, mine: false, text: "line" });
  hold(api.callChat.list, { room_key: "room-1" }, [line(1)]);
  const root = await mount(<Room />);
  expect(seen.rows).toHaveLength(1);
  answer = [line(1), line(2)];
  await act(async () => root.render(<Room />));
  expect(seen.arrived).toBeNull();
  answer = [line(1), line(2), line(3)];
  await act(async () => root.render(<Room />));
  expect(seen.arrived?.at).toBe(3);
  await act(async () => root.unmount());
});
