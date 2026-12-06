// ct-106297: closing a card must not hand the next click to the card that
// slid up under a pointer that never moved.
//
// A person clearing Needs You leaves the pointer where it is and clicks Close,
// Close, Close. Each close collapses the card out (afterSessionExits in
// store/undoActions.ts) and the store write drops its row, so the card below
// moves up into the spot under the pointer. The next quick click then lands on
// that card's body and opens a card the person never aimed at (a replay showed
// body clicks on three different cards between Close clicks while the count
// fell by one each time).
//
// jsdom lays nothing out, so the test lays the list out itself: the cards
// stack in DOM order, each ROW_H tall, a collapsed one (its collapse ended)
// 0 tall, and a row that holds an explicit pixel height (style height or
// min-height) keeps it. The second
// click goes to whatever that layout puts under the pointer, with no pointer
// movement after the first: the body of the card there when it is a card, else
// the element there. The list mirrors the inbox's: one wrapper per live row,
// the real SessionCard inside, Close wired to animatedCloseSessions as
// GlobalSessionPanel wires it.
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html class=\"modern-style\"><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent,
  FocusEvent: dom.window.FocusEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  DocumentFragment: dom.window.DocumentFragment,
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).getComputedStyle ??= dom.window.getComputedStyle.bind(dom.window);
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { MemoryRouter } = await import("react-router");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { ThemeContext } = await import("../ThemeProvider");
const { useInboxStore, isSessionHidden } = await import("../../store/inboxStore");
const { animatedCloseSessions } = await import("../../store/undoActions");
const { SessionCard } = await import("./SessionCard");

const NOW = Date.now();
const ids = ["jx7000000000000000000000000000sh1", "jx7000000000000000000000000000sh2", "jx7000000000000000000000000000sh3", "jx7000000000000000000000000000sh4"];
const titles = ["Session reset", "VAPT lab ops", "Task planner review fixes", "Retry the deploy"];
const rows = ids.map((id, i) => ({
  _id: id, session_id: `s-${id}`, agent_type: "claude_code", title: titles[i], message_count: 12,
  updated_at: NOW - (i + 1) * 60_000, agent_status_updated_at: NOW - (i + 1) * 60_000, started_at: NOW - 3_600_000,
  last_heartbeat: NOW - 1_000, is_idle: true, agent_status: "idle", awaiting_input: true, has_pending: false,
  is_connected: true, project_path: "/src/codecast", git_root: "/src/codecast", user_id: "me", idle_summary: "Waiting on you",
})) as any[];

useInboxStore.setState({ currentUser: { _id: "me", name: "Me" }, clientStateInitialized: true } as any);
useInboxStore.getState().syncTable("sessions", rows);

const MODERN = { theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any;
const convex = offlineConvexClient("https://example.convex.cloud");
const opened: string[] = [];

const live = (s: any) => !!s && !isSessionHidden(s) && !s.inbox_closed_at && !s.inbox_killed_at;

function NeedsYou() {
  const sessions = useInboxStore((s) => s.sessions);
  const shown = ids.map((id) => sessions[id]).filter(live);
  return (
    <div data-list>
      {shown.map((session: any) => (
        <div key={session._id} className="relative border-b border-sol-border/30">
          <SessionCard
            session={session}
            isActive={false}
            globalIndex={0}
            sectionStatus="blocked"
            onSelect={(s) => opened.push(s._id)}
            onClose={(id) => { void animatedCloseSessions([id]); }}
            onPin={() => {}}
            sessionLabel={null}
            isFavorite={false}
          />
        </div>
      ))}
    </div>
  );
}

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
await act(async () => {
  root.render(
    <ThemeContext.Provider value={MODERN}>
      <MemoryRouter>
        <ConvexProvider client={convex}>
          <NeedsYou />
        </ConvexProvider>
      </MemoryRouter>
    </ThemeContext.Provider>,
  );
});

// ── The layout jsdom does not do ────────────────────────────────────────────
const ROW_H = 72;
const collapsed = new WeakSet<Element>();
const list = () => host.querySelector("[data-list]")!;
function heightOf(row: HTMLElement): number {
  const held = parseFloat(row.style.height || row.style.minHeight || "");
  if (Number.isFinite(held)) return held;
  return row.classList.contains("session-dismissing") && collapsed.has(row) ? 0 : ROW_H;
}
/** The list's row under a pointer `y` pixels below the list's top. */
function rowAt(y: number): HTMLElement | null {
  let top = 0;
  for (const row of Array.from(list().children) as HTMLElement[]) {
    const h = heightOf(row);
    if (y >= top && y < top + h) return row;
    top += h;
  }
  return null;
}
/** What a click at `y` hits: the Close of the card there when `onClose`,
 *  else its body; the bare row when the row holds no card. */
function targetAt(y: number, onClose: boolean): Element | null {
  const row = rowAt(y);
  if (!row) return null;
  const card = row.querySelector("[data-session-id]");
  if (!card) return row;
  return onClose ? card.querySelector("[data-mc-tools] button[aria-label=Close]") : card.querySelector(":scope > [role=button]");
}
const cardIdAt = (y: number) => rowAt(y)?.querySelector("[data-session-id]")?.getAttribute("data-session-id") ?? null;

const W = dom.window;
async function pointerArrives(el: Element) {
  await act(async () => {
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      el.dispatchEvent(new W.MouseEvent(type, { bubbles: !type.endsWith("enter"), clientX: 300, clientY: 10 }));
    }
  });
}
async function click(el: Element | null) {
  if (!el) return;
  await act(async () => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      el.dispatchEvent(new W.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: 300, clientY: 10 }));
    }
  });
}
/** Let every running collapse end (as its CSS animation would) and the
 *  writes that waited on it land. Never awaits the gesture itself: a fix may
 *  rightly hold the write until the pointer leaves. */
async function collapsesEnd() {
  await act(async () => {
    for (const row of Array.from(list().children)) {
      if (!row.classList.contains("session-dismissing")) continue;
      collapsed.add(row);
      row.dispatchEvent(new W.Event("animationend"));
    }
    await new Promise((r) => setTimeout(r, 30));
  });
}

// The pointer sits on the first card's Close, 10px below the list's top.
const Y = 10;

test("the click after a close does not open the card that slid up under the pointer", async () => {
  expect(cardIdAt(Y)).toBe(ids[0]);
  await pointerArrives(targetAt(Y, true)!);
  // Hovering re-renders the card (its tooltip trigger), so find Close again.
  const close = targetAt(Y, true);
  expect(close).not.toBeNull();
  await click(close);
  await collapsesEnd();

  // The person clicks again at once, the pointer exactly where it was. The
  // replay's clicks landed on card bodies, so that is the click sent: the body
  // of the card now under the pointer.
  const now = cardIdAt(Y);
  opened.length = 0;
  await click(targetAt(Y, false));
  const wrong = opened.filter((id) => id !== ids[0]);
  if (wrong.length) {
    throw new Error(
      `a body click right after closing "${titles[0]}", with the pointer still, opened ${wrong.map((id) => `"${titles[ids.indexOf(id)]}"`).join(", ")}: ` +
      `that card slid up under the pointer when the closed card collapsed out (card under the pointer now: ${now ? `"${titles[ids.indexOf(now)]}"` : "none"})`,
    );
  }
  expect(wrong).toEqual([]);
  await act(async () => { root.unmount(); });
});
