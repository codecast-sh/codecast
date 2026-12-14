// A priority a session runs, on /priorities (design doc pl-1202, Approved
// look; ct-110188), mounted in jsdom over the list's fixtures. Proves: on its
// owner's row the title opens its session (any other row's opens its page);
// its ⋯ leads with Open page and keeps New session (any other row's has New
// session and no Open page); its open card sits under the title in
// yellow and opens in place to be answered, only while it has one; its done
// condition follows, led by the session's state; its own session is not
// listed again among the work; a teammate reads the done condition and no
// session link.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritySessionRow.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { act } = (await import("react")) as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { EVERYONE_PATH, HISTORY, NOW, block, itemIds, mount, row, sess, task, seedNeedsYou } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");

const SESSION = fixtureId("prises");
const DONE_WHEN = "Changes deploy with no one watching";
/** pri-1: its owner's, its session runs it; pri-2: an ordinary one of theirs; pri-3: a teammate's its session runs. */
const ROWS = [
  row(1, "Deploys as one system", 1, [
    sess("prises", "Deploys as one system", "dormant", 1),
    task("ct-101", "Auto-deploy from main", "open", "high"),
  ], { session_run: true, session_id: SESSION, done_when: DONE_WHEN }),
  row(2, "Trustworthy eval suite", 2, [task("ct-201", "Make every eval runnable", "open", "high")]),
  row(3, "Find funnel friction", null, [task("ct-301", "Test the search thesis", "open", "high")], {
    mine: false, user_id: fixtureId("mate"), owner: "Sam Mate", rank_source: null, session_run: true, done_when: "The experiment runs weekly on its own",
  }),
];
const CARD = {
  _id: "dec1", short_id: "dc-1", conversation_id: SESSION, session_id: "uuid-prises", question: "Split it: shipping first, broker requests next?",
  options: [{ label: "Split it", meaning: "Two priorities" }, { label: "Keep one", meaning: "Done when a broker's idea ships" }],
  blocking: true, status: "pending", created_at: NOW - 60_000,
};

const view = () => <PrioritiesView rows={ROWS as any} history={HISTORY as any} layout="wide" />;
const title = (el: HTMLElement, id: string) => block(el, id).querySelector("[data-priority-title]") as HTMLAnchorElement;
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: k, bubbles: true })); });
const menuActs = () => [...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"));
const setCards = (cards: unknown[]) => useInboxStore.setState({ sessionDecisions: Object.fromEntries(cards.map((c: any) => [c._id, c])) } as any);
afterEach(() => setCards([]));

test("its owner's row: the title opens its session; any other row's opens its page", async () => {
  const page = await mount(view(), EVERYONE_PATH);
  try {
    expect(title(page.container, "pri-1").getAttribute("href")).toBe(`/conversation/${SESSION}`);
    expect(title(page.container, "pri-1").getAttribute("data-opens")).toBe("session");
    expect(title(page.container, "pri-2").getAttribute("href")).toBe("/priorities/pri-2");
    // A teammate's row a session runs: no session link, its page as before.
    expect(title(page.container, "pri-3").getAttribute("href")).toBe("/priorities/pri-3");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("its ⋯ leads with Open page and keeps New session; an ordinary row's has New session and no Open page", async () => {
  const page = await mount(view());
  try {
    await key(block(page.container, "pri-1").querySelector('[data-priority-menu="pri-1"]')!, "Enter");
    const acts = menuActs();
    expect(acts[0]).toBe("open-page");
    expect(acts).toContain("new-session");
    const open = document.querySelector('[role="menuitem"][data-act="open-page"]') as HTMLAnchorElement;
    expect(open.textContent).toBe("Open page");
    expect(open.getAttribute("href")).toBe("/priorities/pri-1");
    await key(document.activeElement ?? document.body, "Escape");
    await key(block(page.container, "pri-2").querySelector('[data-priority-menu="pri-2"]')!, "Enter");
    expect(menuActs()).toContain("new-session");
    expect(menuActs()).not.toContain("open-page");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("its open card sits under the title in yellow and opens in place, answerable; with none, no card line", async () => {
  const page = await mount(view());
  try {
    const lines = () => block(page.container, "pri-1").querySelector("[data-session-lines]") as HTMLElement;
    expect(lines().querySelector("[data-session-card]")).toBeNull();
    await act(async () => { setCards([CARD, { ...CARD, _id: "dec0", question: "An answered one", status: "answered", created_at: NOW }]); });
    const card = lines().querySelector("[data-session-card]") as HTMLButtonElement;
    expect(card.textContent).toBe(CARD.question);
    expect(card.className).toContain("text-sol-yellow");
    // An answered card, even a newer one, is not open.
    // The card line comes first, then the done line, then the work.
    expect([...lines().children].map((c) => (c.hasAttribute("data-done-line") ? "done" : "card"))).toEqual(["card", "done"]);
    await act(async () => { card.click(); });
    const opened = document.querySelector("[data-session-card-open]") as HTMLElement;
    expect(opened).not.toBeNull();
    expect(opened.textContent).toContain("Split it");
    expect(opened.textContent).toContain("Keep one");
    // A pass's priority card sitting in the session is not its card.
    await act(async () => { setCards([{ ...CARD, priority_card: { changes: [] } }]); });
    expect(lines().querySelector("[data-session-card]")).toBeNull();
    // Another session's card is not this row's.
    await act(async () => { setCards([{ ...CARD, conversation_id: fixtureId("other") }]); });
    expect(lines().querySelector("[data-session-card]")).toBeNull();
    expect(block(page.container, "pri-2").querySelector("[data-session-lines]")).toBeNull();
  } finally {
    await page.unmount();
  }
}, 30_000);

test("its done line is led by its session's state, and the session is not listed again among the work", async () => {
  const page = await mount(view());
  const clear = seedNeedsYou("prises");
  try {
    const done = () => block(page.container, "pri-1").querySelector("[data-done-line]") as HTMLElement;
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(done().textContent).toBe(DONE_WHEN);
    // Blocked on its person in the sidebar: Needs you, in the app's own session mark, and the line opens the session to answer it.
    expect(done().getAttribute("data-session-state")).toBe("needs_you");
    expect(done().querySelector('[data-status-mark="needs_you"]')).not.toBeNull();
    expect(done().tagName).toBe("A");
    expect(done().getAttribute("href")).toBe(`/conversation/${SESSION}`);
    expect(itemIds(block(page.container, "pri-1"))).toEqual(["ct-101"]);
  } finally {
    clear();
    await page.unmount();
  }
}, 30_000);

test("while its session sleeps, its done line is led by the done condition's flag, never the work's moon, and still opens the session", async () => {
  const page = await mount(view());
  try {
    const done = block(page.container, "pri-1").querySelector("[data-done-line]") as HTMLElement;
    expect(done.getAttribute("data-session-state")).toBe("dormant");
    expect(done.querySelector("[data-done-flag]")).not.toBeNull();
    expect(done.querySelector("[data-status-mark]")).toBeNull();
    expect(done.getAttribute("href")).toBe(`/conversation/${SESSION}`);
    // Lighter than the work it sits above.
    expect(done.className).toContain("text-sol-text-muted");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("its owner's row the server sent no session id: the flag and the done condition, opening nothing", async () => {
  const rows = [row(4, "Calibrate priorities", 1, [task("ct-401", "Flow for feedback", "open", "high")], { session_run: true, done_when: "Feedback lands in one tap" })];
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    const done = block(page.container, "pri-4").querySelector("[data-done-line]") as HTMLElement;
    expect(done.textContent).toBe("Feedback lands in one tap");
    expect(done.querySelector("[data-done-flag]")).not.toBeNull();
    expect(done.tagName).toBe("DIV");
    expect(title(page.container, "pri-4").getAttribute("href")).toBe("/priorities/pri-4");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("before a goal is agreed, its done line says so and opens the session; with no other work it never says nothing is linked", async () => {
  const rows = [row(5, "Huddle summon", 1, [sess("prises", "Huddle summon", "dormant", 1)], { session_run: true, session_id: SESSION })];
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    const b = block(page.container, "pri-5");
    const done = b.querySelector("[data-done-line]") as HTMLElement;
    expect(done.textContent).toBe("No goal agreed yet");
    expect(done.hasAttribute("data-done-missing")).toBe(true);
    expect(done.getAttribute("href")).toBe(`/conversation/${SESSION}`);
    expect(b.querySelector("[data-items-empty]")).toBeNull();
  } finally {
    await page.unmount();
  }
}, 30_000);

test("a teammate reads the done condition led by a flag, and nothing of the session", async () => {
  const page = await mount(view(), EVERYONE_PATH);
  try {
    const b = block(page.container, "pri-3");
    const done = b.querySelector("[data-done-line]") as HTMLElement;
    expect(done.textContent).toBe("The experiment runs weekly on its own");
    expect(done.hasAttribute("data-session-state")).toBe(false);
    expect(done.querySelector("[data-status-mark]")).toBeNull();
    expect(done.querySelector("[data-done-flag]")).not.toBeNull();
    expect(b.querySelector("[data-session-card]")).toBeNull();
    expect(b.innerHTML).not.toContain("/conversation/");
  } finally {
    await page.unmount();
  }
}, 30_000);
