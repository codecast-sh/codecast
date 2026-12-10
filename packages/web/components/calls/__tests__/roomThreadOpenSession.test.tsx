// ct-108567: on a call's own page, the agent chip's "Open the agent's session"
// button must take the person to that session. Mounts the thread the way the
// call page does (surface="page", no panel), inside a router at the call's
// address, presses the button and reads where the person ended up: the address
// must have left the call and name the session (/conversation/<id> or
// /inbox?s=<id>). Writing only the rail's highlight pointer opens nothing.
//
// Every module mocked here is spread from the real one and put back in
// afterAll, because mock.module is process global in a combined run.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const realCallManager = { ...(await import("../../../lib/calls/callManager")) };
mock.module("../../../lib/calls/callManager", () => ({ ...realCallManager, getRoom: () => null, ringInto: async () => {} }));
const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQueries: () => ({}),
  useQuery: () => undefined,
  useMutation: () => async () => {},
  useConvex: () => ({ mutation: async () => {} }),
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh/calls/t1", pretendToBeVisual: true });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
(dom.window as any).ResizeObserver = TestResizeObserver;
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: TestResizeObserver,
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { RoomThread } = await import("../RoomThread");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
  mock.module("../../../lib/calls/callManager", () => realCallManager);
  mock.module("convex/react", () => realConvexReact);
});

const START = 1_700_000_000_000;
let where = "";
function Where() {
  const loc = useLocation();
  where = loc.pathname + loc.search;
  return null;
}

test("the call page's Open the agent's session button takes the person to that session", async () => {
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    liveRooms: [],
    tabs: [],
    activeTabId: null,
    sessions: { conv_agent: { _id: "conv_agent", title: "Agent in the call", agent_type: "claude_code", agent_status: "idle", updated_at: START } },
  } as any);
  const call = {
    _id: "t1",
    room_key: "session:conv_room",
    status: "ended",
    started_at: START,
    ended_at: START + 60_000,
    segments: [],
    summary: null,
    action_items: [],
    routes: [{ kind: "session", target: "conv_agent", mode: "live", added_by: "u-me" }],
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() =>
    root.render(
      <MemoryRouter initialEntries={["/calls/t1"]}>
        <Where />
        <RoomThread roomKey="session:conv_room" call={call as any} rows={[]} liveTranscriptId={null} surface="page" seated={false} />
      </MemoryRouter>,
    ),
  );
  expect(where).toBe("/calls/t1");
  const open = container.querySelector<HTMLButtonElement>('button[aria-label="Open the agent\'s session"]');
  expect(open).not.toBeNull();
  await act(() => open!.click());
  // The person left the call page for the agent's session.
  expect(where).not.toBe("/calls/t1");
  expect(where).toContain("conv_agent");
  await act(() => root.unmount());
});
