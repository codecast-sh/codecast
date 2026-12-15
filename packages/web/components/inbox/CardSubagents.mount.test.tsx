// A card's subagents under it, mounted in jsdom from real rows through the
// shared helper (store subagentRowsOf): one short row each (mark, title, state
// word) most urgent first, opening that subagent, the open one highlighted;
// past the cap the rest fold into one line of a mark and a count per state,
// each count opening the newest of those in its state.
//
// Run: bun test components/inbox/CardSubagents.mount.test.tsx
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { InboxSession } from "../../store/inboxStore";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let parts: typeof import("./SessionCardParts");
let rowsOf: typeof import("../../store/inboxStore").subagentRowsOf;
let dom: { window: { close(): void } };

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const d = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  dom = d;
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver"]) {
    const v = (d.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  parts = await import("./SessionCardParts");
  ({ subagentRowsOf: rowsOf } = await import("../../store/inboxStore"));
}, 60_000);

afterAll(() => {
  if (root) React.act(() => root!.unmount());
  closeDomWindow(dom);
});

let root: ReturnType<typeof createRoot> | null = null;
const opened: string[] = [];
beforeEach(() => {
  opened.length = 0;
  if (root) React.act(() => root!.unmount());
  root = null;
  document.body.innerHTML = "<div id='root'></div>";
});

const NOW = 1_700_000_000_000;
let seq = 0;
const row = (title: string, ageMin: number, extra: Record<string, unknown> = {}): InboxSession => ({
  _id: `jx7${String(++seq).padStart(29, "0")}`,
  session_id: `s${seq}`,
  agent_type: "claude_code",
  title,
  message_count: 6,
  updated_at: NOW - ageMin * 60_000,
  agent_status_updated_at: NOW - ageMin * 60_000,
  started_at: NOW - 60 * 60_000,
  last_heartbeat: NOW - 5_000,
  is_idle: true,
  has_pending: false,
  is_connected: true,
  is_subagent: true,
  ...extra,
}) as InboxSession;

const oldWork = row("Search auth", 9, { is_idle: false, agent_status: "working" });
const newWork = row("Read docs", 2, { is_idle: false, agent_status: "working" });
const ask = row("Deploy worker", 5, { spawned_by_conversation_id: "jx7parent", agent_status: "idle" });
const doneSub = row("Map routes", 4, { status: "completed" });
const kids = [oldWork, doneSub, newWork, ask];

const render = (el: React.ReactElement) => {
  root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(el));
};
const onOpen = (s: InboxSession) => { opened.push(s.title as string); };
const click = (el: Element) => React.act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });

test("one row each, most urgent first, mark and title, the state's word in its name", () => {
  render(React.createElement(parts.CardSubagentRows, { rows: rowsOf(kids, NOW, "active_done"), activeSessionId: null, onOpen }));
  const rows = [...document.querySelectorAll<HTMLElement>("[data-sv-subagent-row]")];
  expect(rows.map((r) => r.textContent)).toEqual(["Deploy worker", "Read docs", "Search auth", "Map routes"]);
  expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual(["Deploy worker, Needs you", "Read docs, Working", "Search auth, Working", "Map routes, Done"]);
  expect(rows.map((r) => r.querySelector("[data-status-mark]")?.getAttribute("data-status-mark"))).toEqual(["needs_you", "working", "working", "done"]);
});

test("a row opens its subagent, and the open one is highlighted", () => {
  render(React.createElement(parts.CardSubagentRows, { rows: rowsOf(kids, NOW, "active"), activeSessionId: String(newWork._id), onOpen }));
  const rows = [...document.querySelectorAll<HTMLElement>("[data-sv-subagent-row]")];
  expect(rows).toHaveLength(3);
  expect(rows.filter((r) => r.dataset.active).map((r) => r.dataset.svSubagentRow)).toEqual([String(newWork._id)]);
  click(rows[2]);
  expect(opened).toEqual(["Search auth"]);
});

// Nine subagents: four waiting on you, five working, newest first in each.
const fanOut = [
  ...Array.from({ length: 4 }, (_, i) => row(`Ask ${i}`, 1 + i, { spawned_by_conversation_id: "jx7parent", agent_status: "idle" })),
  ...Array.from({ length: 5 }, (_, i) => row(`Work ${i}`, 1 + i, { is_idle: false, agent_status: "working" })),
];

test("past five rows the rest fold into one line: a plus, then a mark and a count per state", () => {
  render(React.createElement(parts.CardSubagentRows, { rows: rowsOf(fanOut, NOW, "all"), activeSessionId: null, onOpen }));
  expect([...document.querySelectorAll<HTMLElement>("[data-sv-subagent-row]")].map((r) => r.textContent)).toEqual(["Ask 0", "Ask 1", "Ask 2", "Ask 3", "Work 0"]);
  const overflow = document.querySelector<HTMLElement>("[data-sv-subagent-overflow]")!;
  expect(overflow.dataset.svSubagentOverflow).toBe("4");
  expect(overflow.textContent).toBe("+4");
  const counts = [...overflow.querySelectorAll<HTMLElement>("[data-sv-subagents-state]")];
  expect(counts.map((b) => [b.dataset.svSubagentsState, b.textContent, b.getAttribute("aria-label")])).toEqual([["working", "4", "4 more subagents working"]]);
  click(counts[0]);
  expect(opened).toEqual(["Work 1"]);
});

test("the overflow line's counts split by state", () => {
  const mixed = [...fanOut, row("Done one", 3, { status: "completed" })];
  render(React.createElement(parts.CardSubagentRows, { rows: rowsOf(mixed, NOW, "all"), activeSessionId: null, onOpen }));
  const counts = [...document.querySelectorAll<HTMLElement>("[data-sv-subagent-overflow] [data-sv-subagents-state]")];
  expect(counts.map((b) => [b.dataset.svSubagentsState, b.textContent])).toEqual([["working", "4"], ["done", "1"]]);
});

test("the open subagent keeps a row past the cap", () => {
  const rows = rowsOf(fanOut, NOW, "all");
  const last = rows[rows.length - 1].session;
  render(React.createElement(parts.CardSubagentRows, { rows, activeSessionId: String(last._id), onOpen }));
  const drawn = [...document.querySelectorAll<HTMLElement>("[data-sv-subagent-row]")];
  expect(drawn).toHaveLength(5);
  expect(drawn[4].dataset.svSubagentRow).toBe(String(last._id));
  expect(drawn[4].dataset.active).toBe("true");
});

test("no rows when the filter keeps nothing", () => {
  render(React.createElement(parts.CardSubagentRows, { rows: rowsOf([doneSub], NOW, "active"), activeSessionId: null, onOpen }));
  expect(document.getElementById("root")!.innerHTML).toBe("");
});

// ct-112106: the overflow line's leading "+" reads as show-more, so pressing it
// must answer, and the sidebar must then list every folded subagent as a row
// that opens it (the per-state counts reach only the newest in each state).
test("pressing the overflow line's plus lists the folded subagents, each opening its own", () => {
  render(React.createElement(parts.CardSubagentRows, { rows: rowsOf(fanOut, NOW, "all"), activeSessionId: null, onOpen }));
  const overflow = document.querySelector<HTMLElement>("[data-sv-subagent-overflow]")!;
  const walker = document.createTreeWalker(overflow, 4 /* NodeFilter.SHOW_TEXT */);
  let plusText: Text | null = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n as Text).data.trim().startsWith("+")) { plusText = n as Text; break; }
  expect(plusText).not.toBeNull();
  const plus = plusText!.parentElement!.closest<HTMLElement>("button, [role=button]");
  expect(plus).not.toBeNull();
  expect(plus!.closest("[aria-hidden=true]")).toBeNull();
  expect(plus!.getAttribute("aria-label")).toBe("Show 4 more subagents");
  expect(plus!.getAttribute("aria-expanded")).toBe("false");
  click(plus!);
  const titles = [...document.querySelectorAll<HTMLElement>("[data-sv-subagent-row]")].map((r) => r.textContent);
  for (const s of fanOut) expect(titles).toContain(s.title as string);
  const folded = [...document.querySelectorAll<HTMLElement>("[data-sv-subagent-row]")].find((r) => r.textContent === "Work 4")!;
  click(folded);
  expect(opened).toEqual(["Work 4"]);
});

test("the minus folds the listed subagents back under the plus", () => {
  render(React.createElement(parts.CardSubagentRows, { rows: rowsOf(fanOut, NOW, "all"), activeSessionId: null, onOpen }));
  click(document.querySelector("[data-sv-subagent-fold=unfold]")!);
  expect(document.querySelectorAll("[data-sv-subagent-row]")).toHaveLength(9);
  expect(document.querySelector("[data-sv-subagent-overflow]")).toBeNull();
  const minus = document.querySelector<HTMLElement>("[data-sv-subagent-fold=fold]")!;
  expect(minus.getAttribute("aria-expanded")).toBe("true");
  expect(minus.getAttribute("aria-label")).toBe("Show fewer subagents");
  click(minus);
  expect(document.querySelectorAll("[data-sv-subagent-row]")).toHaveLength(5);
  expect(document.querySelector<HTMLElement>("[data-sv-subagent-overflow]")!.textContent).toBe("+4");
});
