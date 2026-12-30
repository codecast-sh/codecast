// Done in a conversation's header and Session menu is the inbox's own: the same retire question for a role's own session, the same
// review (killReviewOf), and the kill with its close advice and undo.
import { afterAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/conversation/x", pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
  DocumentFragment: w.DocumentFragment, KeyboardEvent: w.KeyboardEvent, Event: w.Event, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter, requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../store/inboxStore");
const { seatKillAsk, closeSeatKillAsk } = await import("../lib/seatKill");
const { useDoneFromHeader } = await import("./useDoneFromHeader");

const NOW = Date.now();
const working = { _id: "c-working", title: "Fix the sync", message_count: 12, agent_status: "working", updated_at: NOW - 1000, is_idle: false };
const quiet = { _id: "c-quiet", title: "Done one", message_count: 12, agent_status: "idle", updated_at: NOW - 3_600_000, is_idle: true };
const seat = { ...working, _id: "c-seat", standing_role_id: "role-1" };

async function press(id: string, working = false) {
  let request = () => {};
  function Header() {
    const f = useDoneFromHeader(id, working);
    request = f.requestDone;
    return <>{f.doneDialog}</>;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<Header />); });
  await act(async () => { request(); });
  const confirmButton = document.querySelector("[data-switch-confirm]") as HTMLElement | null;
  const text = document.body.textContent ?? "";
  const done = async (confirm: boolean) => {
    if (confirm) await act(async () => { confirmButton?.click(); });
    await act(async () => { root.unmount(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    host.remove();
  };
  return { confirmButton, text, done };
}

describe("Done from inside a conversation", () => {
  test("goes through every Kill surface's rule", async () => {
    const before = useInboxStore.getState();
    const killed: string[] = [];
    useInboxStore.setState({ sessions: { ...before.sessions, [working._id]: working, [quiet._id]: quiet, [seat._id]: seat }, killSession: (id: string) => { killed.push(id); } } as any);
    try {
      // Mid-turn: the shared review names what is cut off, and nothing ends until confirmed.
      const busy = await press(working._id);
      expect(busy.text).toContain("Unfinished turns");
      expect(killed).toEqual([]);
      await busy.done(true);
      expect(killed).toEqual([working._id]);

      // Nothing in flight: it ends at once, as Done does everywhere.
      const idle = await press(quiet._id);
      expect(idle.confirmButton).toBeNull();
      await idle.done(false);
      expect(killed).toEqual([working._id, quiet._id]);

      // A row whose liveness lags (is_idle unset) still names the cut-off
      // turn when the header sees one running.
      const lagging = { ...quiet, _id: "c-lagging", is_idle: undefined, agent_status: undefined };
      useInboxStore.setState({ sessions: { ...useInboxStore.getState().sessions, [lagging._id]: lagging } } as any);
      const header = await press(lagging._id, true);
      expect(header.text).toContain("Unfinished turns");
      await header.done(false);

      // A role's own session asks to retire instead, and is not killed.
      const role = await press(seat._id);
      expect(role.confirmButton).toBeNull();
      expect(seatKillAsk.get()).toBe("role-1");
      await role.done(false);
      expect(killed).toEqual([working._id, quiet._id]);
    } finally {
      closeSeatKillAsk();
      useInboxStore.setState({ sessions: before.sessions, killSession: before.killSession } as any);
    }
  });
});
