import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

// The inbox panel's Decisions section is the queue: its count is the queue's
// length, its rows open each decision's own page (/decisions/<id>, the one
// place a decision is answered), and the row whose page is open is lit. A
// terminal prompt has no page, so its row opens the session.

import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/decisions", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  // Prism (reached through the markdown renderer) polyfills Element.prototype at import.
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_A = "convaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CONV_B = "convbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const item = (key: string, conversationId: string, sessionTitle: string) => ({
  key,
  source: "decide" as const,
  shortId: `sd-${key}`,
  decisionId: `id${key}`,
  conversationId,
  sessionTitle,
  question: `question ${key}`,
  options: [{ label: "yes" }, { label: "no" }],
  blocking: true,
  createdAt: 1,
});

const CONV_C = "convcccccccccccccccccccccccccccc";
// Queue order interleaves the two sessions: A, B, A, then a terminal prompt.
const queue = [
  item("a1", CONV_A, "Alpha"),
  item("b1", CONV_B, "Beta"),
  item("a2", CONV_A, "Alpha"),
  { key: `ask:${CONV_C}`, source: "permission" as const, conversationId: CONV_C, session: { _id: CONV_C, title: "Gamma" } as any, question: "Gamma", options: [], blocking: true, createdAt: 2 },
];

const realQueueModule = { ...(await import("../../../hooks/useDecisionQueue")) };
mock.module("../../../hooks/useDecisionQueue", () => ({ ...realQueueModule, useDecisionQueue: () => queue }));
const { InboxDecisionQueue } = await import("../InboxDecisionQueue");
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const rows = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>("[data-decision-queue-row]")];
const litRow = (c: HTMLElement) => rows(c).find((r) => r.getAttribute("data-here") === "true");

describe("the inbox panel's Decisions section", () => {
  let container: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeAll(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterAll(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const selected: string[] = [];
  const panel = <InboxDecisionQueue collapsed={false} onToggle={() => {}} extraSessions={[]} onSelectSession={(s) => selected.push(s._id)} />;
  const at = (path: string) => act(async () => root.render(<MemoryRouter key={path} initialEntries={[path]}>{panel}</MemoryRouter>));

  test("the header counts the queue and rows carry queue positions under their session", async () => {
    await at("/inbox");
    expect(container.querySelector("[data-inbox-section=questions]")?.getAttribute("data-inbox-section-count")).toBe("4");
    expect(rows(container).map((r) => r.getAttribute("data-decision-queue-row"))).toEqual(["1", "3", "2", "4"]);
    expect(container.textContent).toContain("Alpha");
    expect(container.textContent).toContain("Beta");
  });

  test("a decision row opens that decision's page", async () => {
    await at("/inbox");
    expect(rows(container).slice(0, 3).map((r) => r.getAttribute("href"))).toEqual(["/decisions/sd-a1?in=queue", "/decisions/sd-a2?in=queue", "/decisions/sd-b1?in=queue"]);
  });

  // ct-104827: the session's name is the way to its conversation, with the
  // decision folded so the thread shows; the questions open decision pages.
  test("a session's name opens its conversation with the decision folded", async () => {
    const { threadViewRequestedAt } = await import("../../../lib/decisionOpenRegistry");
    await at("/inbox");
    const name = container.querySelector<HTMLElement>(`[data-decision-queue-session="${CONV_A}"]`)!;
    expect(name.tagName).toBe("BUTTON");
    expect(name.getAttribute("href")).toBeNull();
    expect(threadViewRequestedAt(CONV_A)).toBeUndefined();
    await act(async () => name.click());
    expect(threadViewRequestedAt(CONV_A)).toBeNumber();
  });

  test("a terminal prompt's row opens its session", async () => {
    await at("/inbox");
    const row = rows(container).find((r) => r.getAttribute("data-decision-queue-row") === "4")!;
    expect(row.tagName).toBe("BUTTON");
    await act(async () => row.click());
    expect(selected).toEqual([CONV_C]);
  });

  test("the row whose page is open is lit", async () => {
    await at("/decisions/sd-b1");
    expect(litRow(container)?.getAttribute("data-decision-queue-row")).toBe("2");
    expect(litRow(container)?.closest("[data-session-id]")?.getAttribute("data-active")).toBe("true");

    await at("/decisions/SD-A2");
    expect(litRow(container)?.getAttribute("data-decision-queue-row")).toBe("3");
  });

  test("off a decision page no row is lit", async () => {
    await at("/decisions");
    expect(litRow(container)).toBeUndefined();
  });

  test("collapsed, it draws only the open session's card, as a peek", async () => {
    const collapsed = (active: string | null) => (
      <MemoryRouter><InboxDecisionQueue collapsed onToggle={() => {}} activeSessionId={active} extraSessions={[]} onSelectSession={() => {}} /></MemoryRouter>
    );
    await act(async () => root.render(collapsed(null)));
    expect(container.querySelector("[data-session-id]")).toBeNull();

    await act(async () => root.render(collapsed(CONV_B)));
    const cards = [...container.querySelectorAll("[data-session-id]")];
    expect(cards.map((c) => c.getAttribute("data-session-id"))).toEqual([CONV_B]);
    expect(cards[0].closest(".inbox-peek")).not.toBeNull();
  });

  // A long priority title beside the session's on one line left the session's a single letter.
  test("the priority chip sits on the chip row under the asks, never on the title's line", async () => {
    // Its own session, with no asks in the queue (CONV_C is the terminal prompt's).
    const CONV_D = "convdddddddddddddddddddddddddddd";
    const session = { _id: CONV_D, title: "A session title that should keep its line", project_path: "/x/codecast" } as any;
    const place = { rank: 3, step: 0, workspace: null, shortId: "pri-3", title: "A long priority title that used to take the line" };
    await act(async () => root.render(
      <MemoryRouter><InboxDecisionQueue collapsed={false} onToggle={() => {}} extraSessions={[session]} onSelectSession={() => {}} priorityPlaceOf={() => place} /></MemoryRouter>,
    ));
    const card = container.querySelector<HTMLElement>(`[data-session-id="${CONV_D}"]`)!;
    const chipRow = card.querySelector("[data-decision-queue-chips]")!;
    expect(chipRow.querySelector("[data-priority-rank='3']")).not.toBeNull();
    // The title's line holds only the compact list's copy, hidden elsewhere (modernSessionCard.css), as on a session card.
    const titleLine = card.firstElementChild!;
    expect(titleLine.textContent).toContain("A session title that should keep its line");
    const onTitleLine = [...titleLine.querySelectorAll("[data-priority-rank]")];
    expect(onTitleLine.every((c) => c.closest("[data-mc-compact-rank]")?.classList.contains("hidden"))).toBe(true);
    // Compact hides the chip row with the session card's third line.
    expect(chipRow.hasAttribute("data-mc-line3")).toBe(true);
  });
});
