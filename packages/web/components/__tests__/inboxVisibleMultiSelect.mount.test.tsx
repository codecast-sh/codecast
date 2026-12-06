// ct-106296: clearing a crowded inbox took one Close click per card (44 in a
// row, recorded as a rage click), because cards tick only by ⌘/shift-click and
// nothing on screen says so until one is already ticked. The WHOLE panel
// mounted over a seeded store, nothing selected, no modifier held:
// - every session card carries a control that ticks it on a plain click, and
//   ticking three that way brings up the selection bar with its bulk Stash,
//   which takes all three in one press;
// - the header of the section holding those cards offers a close-all or
//   select-all for that section.
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/inbox",
  pretendToBeVisual: true,
});
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// Only the transports are faked; the panel, the cards, the hooks and the store are real.
const client = { query: async () => null, mutation: async () => null };
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => client,
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const { useInboxStore, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { useInboxSelection } = await import("../../lib/inboxSelection");
const { SessionListPanel } = await import("../GlobalSessionPanel");

const NOW = Date.now();
const id = (tag: string) => tag.padEnd(32, "0");
const CARDS = [id("alpha"), id("bravo"), id("charlie"), id("delta")];

function row(_id: string, title: string) {
  return {
    _id,
    session_id: `s-${_id.slice(0, 6)}`,
    user_id: "me",
    owned_by_me: true,
    status: "active",
    title,
    started_at: NOW - 3_600_000,
    updated_at: NOW - 60_000,
    last_heartbeat: NOW - 1_000,
    message_count: 12,
    is_connected: true,
    is_idle: true,
    agent_status: "idle",
    project_path: "/src/project",
    session_error: null,
  };
}

function seed() {
  __resetInboxPlacementCacheForTests();
  useInboxSelection.setState({ ids: [], anchorId: null } as any);
  useInboxStore.setState({
    sessions: Object.fromEntries(CARDS.map((c, i) => [c, row(c, `Card ${i + 1}`)])),
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    currentUser: { _id: "me", name: "Jason" },
    teams: [{ _id: "t1", name: "Team", role: "admin", features: {} }],
    clientState: { ui: { inbox_scope: "mine", show_old: true, inbox_view_mode: "grouped", active_team_id: "t1" } },
  } as any);
}

async function mountInbox() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

// A plain click: no ⌘, ctrl or shift.
const plainClick = async (el: Element) => {
  await act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
};

const label = (el: Element) => `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`.trim();

/** The card's own tick control, whatever shape the fix gives it: a checkbox, or a control named "Select…". */
function tickControl(host: HTMLElement, sessionId: string): HTMLElement | null {
  const card = host.querySelector(`[data-session-id="${sessionId}"]`);
  if (!card) return null;
  const candidates = [...card.querySelectorAll<HTMLElement>('[role="checkbox"], input[type="checkbox"], [data-select-toggle], button, [role="button"]')];
  return candidates.find((el) =>
    el.matches('[role="checkbox"], input[type="checkbox"], [data-select-toggle]') || /^\s*(select|tick)\b/i.test(el.getAttribute("aria-label") ?? ""),
  ) ?? null;
}

beforeEach(() => { document.body.innerHTML = ""; });

test("with nothing selected, plain clicks tick several cards and one press stashes them all", async () => {
  seed();
  const m = await mountInbox();
  expect(m.host.querySelectorAll("[data-session-id]").length).toBe(CARDS.length);
  expect(m.host.querySelector("[data-sel-bar]")).toBeNull();

  // Every card shows a way into the selection, without a modifier key.
  const missing = CARDS.filter((c) => !tickControl(m.host, c));
  expect({ cardsWithoutAPlainClickTick: missing }).toEqual({ cardsWithoutAPlainClickTick: [] });

  // Tick three with plain clicks: they are selected, and none of them opened.
  const picked = CARDS.slice(0, 3);
  for (const c of picked) await plainClick(tickControl(m.host, c)!);
  expect([...useInboxSelection.getState().ids].sort()).toEqual([...picked].sort());

  // The selection bar's Stash takes all three in one press.
  const bar = m.host.querySelector("[data-sel-bar]");
  expect(bar?.textContent).toContain("3 selected");
  const stash = [...bar!.querySelectorAll("button")].find((b) => /stash/i.test(b.textContent ?? ""))!;
  await plainClick(stash);
  // All three leave the list (stashed together, one undo); the fourth stays.
  await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
  const shown = [...m.host.querySelectorAll("[data-session-id]")].map((el) => el.getAttribute("data-session-id"));
  for (const c of picked) expect(shown).not.toContain(c);
  expect(shown).toContain(CARDS[3]);
  expect(useInboxSelection.getState().ids).toEqual([]);
  await m.unmount();
});

test("the header of the section holding the cards offers a close-all or select-all for it", async () => {
  seed();
  const m = await mountInbox();
  const card = m.host.querySelector(`[data-session-id="${CARDS[0]}"]`)!;
  // The section header this card sits under: the nearest header above it in the document.
  const headers = [...m.host.querySelectorAll<HTMLElement>("[data-inbox-section]")];
  const header = headers.filter((h) => h.compareDocumentPosition(card) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).pop();
  expect(header).toBeTruthy();
  const headerRow = header!.closest("[data-sv-sec-row]") ?? header!.parentElement!;
  const controls = [...headerRow.querySelectorAll<HTMLElement>('button, [role="button"], [role="checkbox"], input[type="checkbox"]')].filter((el) => el !== header);
  const bulk = controls.find((el) => /\b(close|select|stash|clear)\b.*\ball\b|\ball\b.*\b(close|select|stash|clear)\b|^\s*select\s*$/i.test(label(el)) || el.matches('[role="checkbox"], input[type="checkbox"]'));
  expect({ section: header!.getAttribute("data-inbox-section"), headerBulkControl: bulk ? label(bulk) : null })
    .toEqual({ section: header!.getAttribute("data-inbox-section"), headerBulkControl: expect.any(String) });
  await m.unmount();
});
