import { afterAll, describe, expect, it, mock } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
// Loaded before the DOM globals: the store boots its cache hydrate when it
// first loads under a window, and that rebinds dispatch under later files.
import { useInboxStore } from "../../store/inboxStore";

// "Talk to the session" on a decision: the session that asked opens in the
// inbox, selected, in the same tick as the click. Nothing waits on the server:
// it only locates the ask's message for the scroll, and the switch never
// waited for that answer. A stashed or dismissed asker comes back into the inbox for good.
const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/decisions/sd-1", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// The server's findAskMessage answers only when the test says so.
let answer: (v: { message_id: string; timestamp: number } | null) => void = () => {};
const real = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...real,
  useConvex: () => ({ query: () => new Promise((resolve) => { answer = resolve; }) }),
}));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router");
const { useJumpToDecisionAsk } = await import("../useJumpToDecisionAsk");

const CONV = "c".repeat(32);
const DECISION = "d".repeat(32);
const prior = useInboxStore.getState();
let jump: (() => Promise<boolean>) | null = null;
let at = "";
function Probe({ talk }: { talk?: boolean }) {
  jump = useJumpToDecisionAsk(CONV, DECISION, "Ship it?", talk);
  const loc = useLocation();
  at = loc.pathname + loc.search;
  return null;
}

afterAll(() => {
  useInboxStore.setState(prior, true);
  dom.window.close();
  restoreGlobals();
});

describe("useJumpToDecisionAsk", () => {
  it("selects the asking session in the inbox before the server answers, restored if it was hidden", async () => {
    useInboxStore.setState({
      tabs: [],
      activeTabId: null,
      sessions: { [CONV]: { _id: CONV, title: "Asker", inbox_dismissed_at: 1_000 } },
      messages: {},
      currentSessionId: null,
      viewingDismissedId: null,
      pendingNavigateId: null,
      pendingScrollToMessageId: null,
    } as any);
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<MemoryRouter initialEntries={["/decisions/sd-1"]}><Probe /></MemoryRouter>));

    await act(async () => { void jump!(); });
    const st = useInboxStore.getState();
    expect(st.currentSessionId).toBe(CONV);
    expect(st.viewingDismissedId).toBeNull();
    expect(st.sessions[CONV].inbox_dismissed_at).toBeNull();
    expect(at).toBe(`/inbox?s=${CONV}`);
    expect(st.pendingScrollToMessageId).toBeNull();

    // The server names the ask later; the thread then scrolls to it.
    await act(async () => { answer({ message_id: "m_ask", timestamp: 42 }); });
    expect(useInboxStore.getState().pendingScrollToMessageId).toBe("m_ask");
    expect(useInboxStore.getState().pendingScrollToMessageTimestamp).toBe(42);
    await act(async () => root.unmount());
  });

  it("restores and adopts a killed asker (a finished flow station)", async () => {
    useInboxStore.setState({
      sessions: { [CONV]: { _id: CONV, title: "Station", is_subagent: true, parent_conversation_id: "p".repeat(32), inbox_killed_at: 1_000 } },
      currentSessionId: null,
      viewingDismissedId: null,
      pendingNavigateId: null,
      pendingScrollToMessageId: null,
    } as any);
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<MemoryRouter initialEntries={["/decisions/sd-1"]}><Probe /></MemoryRouter>));
    await act(async () => { void jump!(); });
    const st = useInboxStore.getState();
    expect(st.currentSessionId).toBe(CONV);
    expect(st.sessions[CONV].inbox_killed_at).toBeNull();
    // A nested asker is adopted: it stands alone in the inbox from now on.
    expect(st.sessions[CONV].inbox_adopted_at).toBeGreaterThan(0);
    await act(async () => root.unmount());
  });

  it("under the owners model, puts a non-owned non-standing session into the viewer's inbox without touching standing roles", async () => {
    const { putSessionInInbox } = await import("../../lib/putSessionInInbox");
    const ME = "u".repeat(32);
    const ROLE_HAND = "h".repeat(32);
    const SEAT = "s".repeat(32);
    const ownersCalls: Array<[string, any]> = [];
    const realApply = useInboxStore.getState().applySessionOwners;
    useInboxStore.setState({
      currentUser: { _id: ME, name: "Me" },
      sessions: {
        [ROLE_HAND]: { _id: ROLE_HAND, title: "Worker", owners_model: true, owned_by_me: false, org_role_id: "r1" },
        [SEAT]: { _id: SEAT, title: "CEO", owners_model: true, owned_by_me: false, standing_role_id: "r_ceo", is_anchor: true },
      },
      applySessionOwners: ((id: string, change: any) => { ownersCalls.push([id, change]); }) as any,
    } as any);

    putSessionInInbox(ROLE_HAND);
    putSessionInInbox(SEAT);
    expect(ownersCalls).toEqual([[ROLE_HAND, { add: [ME] }]]);
    useInboxStore.setState({ applySessionOwners: realApply } as any);
  });

  it("opening the ask leaves a teammate's session's owners alone; a Talk press adds the viewer", async () => {
    const ME = "u".repeat(32);
    const ownersCalls: Array<[string, any]> = [];
    const realApply = useInboxStore.getState().applySessionOwners;
    const row = { _id: CONV, title: "Sam's session", user_id: "o".repeat(32), owners_model: true, owned_by_me: false };
    useInboxStore.setState({
      currentUser: { _id: ME, name: "Me" },
      applySessionOwners: ((id: string, change: any) => { ownersCalls.push([id, change]); }) as any,
    } as any);
    for (const talk of [false, true]) {
      useInboxStore.setState({ sessions: { [CONV]: { ...row } }, currentSessionId: null, viewingDismissedId: null, pendingNavigateId: null } as any);
      const root = createRoot(document.getElementById("root")!);
      await act(async () => root.render(<MemoryRouter initialEntries={["/decisions/sd-1"]}><Probe talk={talk} /></MemoryRouter>));
      await act(async () => { void jump!(); });
      expect(useInboxStore.getState().currentSessionId).toBe(CONV);
      expect(ownersCalls).toEqual(talk ? [[CONV, { add: [ME] }]] : []);
      await act(async () => root.unmount());
    }
    useInboxStore.setState({ applySessionOwners: realApply } as any);
  });
});
