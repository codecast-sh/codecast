// A priority a session runs, on /priorities (design doc pl-1202, Approved
// look; ct-110188, ct-110988), mounted in jsdom over the list's fixtures.
// Proves: on its owner's row the title opens its session (any other row's
// opens its page); its ⋯ leads with Open page and keeps New session (any
// other row's has New session and no Open page); its goal line follows the
// title on one line, led by its own flag, never the session's state, and
// opens its page, dashed with "No goal agreed yet" while none is written, and on
// its owner's row hovering it offers Discuss with orchestrator; its own
// session is listed among the work, as any session is, only while it needs
// you; a teammate reads the goal and no session link.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritySessionRow.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { act } = (await import("react")) as any;
const { EVERYONE_PATH, HISTORY, block, itemIds, mount, row, sess, task, seedNeedsYou } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");
const { useInboxStore } = await import("../../store/inboxStore");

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
const view = () => <PrioritiesView rows={ROWS as any} history={HISTORY as any} layout="wide" />;
const title = (el: HTMLElement, id: string) => block(el, id).querySelector("[data-priority-title]") as HTMLAnchorElement;
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: k, bubbles: true })); });
const menuActs = () => [...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"));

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

test("its goal line sits under the title on one line, led by its own flag, never the session's state, and opens its page", async () => {
  const page = await mount(view());
  const clear = seedNeedsYou("prises");
  try {
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const goal = block(page.container, "pri-1").querySelector("[data-goal-line]") as HTMLAnchorElement;
    expect(goal.getAttribute("data-goal-line")).toBe("defined");
    expect(goal.textContent).toBe(DONE_WHEN);
    // One line, cut with an ellipsis: the page holds it whole.
    const text = goal.querySelector("[data-goal-text]") as HTMLElement;
    expect(text.className.split(/\s+/)).toContain("truncate");
    expect(text.getAttribute("title")).toBe(DONE_WHEN);
    // Its own glyph, even while its session needs you: the session's mark is on the session's own line.
    expect(goal.querySelector('[data-mark="priority.goal"] [data-goal-glyph="defined"]')).not.toBeNull();
    expect(goal.querySelector("[data-status-mark]")).toBeNull();
    expect(goal.getAttribute("href")).toBe("/priorities/pri-1");
    // The goal line comes before the work.
    const wrap = block(page.container, "pri-1").querySelector("[data-items-wrap]")!;
    expect(wrap.firstElementChild!.querySelector("[data-goal-line]")).toBe(goal);
  } finally {
    clear();
    await page.unmount();
  }
}, 30_000);

test("on its owner's row the goal line's hover holds Discuss with orchestrator, opening its session with the composer started on the goal", async () => {
  const rows = [ROWS[0], row(4, "Calibrate priorities", 2, [task("ct-401", "Flow for feedback", "open", "high")], { session_run: true, session_id: SESSION })];
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    const discuss = (id: string) => block(page.container, id).querySelector('[data-goal-actions] [data-act="discuss"]') as HTMLAnchorElement;
    expect(discuss("pri-1").textContent).toBe("Discuss with orchestrator");
    expect(discuss("pri-1").getAttribute("href")).toBe(`/conversation/${SESSION}?compose=${encodeURIComponent("About the goal: ")}`);
    // With no goal written, it starts on agreeing one.
    expect(discuss("pri-4").getAttribute("href")).toBe(`/conversation/${SESSION}?compose=${encodeURIComponent("Let's agree on a goal: ")}`);
    // A link beside the goal's own, never inside it.
    expect(discuss("pri-1").closest("[data-goal-line]")).toBeNull();
  } finally {
    await page.unmount();
  }
}, 30_000);

test("its own session is listed among the work, its usual line and mark, only while it needs you", async () => {
  const page = await mount(view());
  try {
    // Asleep: not listed; its title opens it.
    expect(itemIds(block(page.container, "pri-1"))).toEqual(["ct-101"]);
    const clear = seedNeedsYou("prises");
    try {
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      const b = block(page.container, "pri-1");
      expect(itemIds(b)).toEqual(["jx7pris", "ct-101"]);
      const line = b.querySelector('li[data-item="jx7pris"]')!;
      expect(line.querySelector('[data-status-mark="needs_you"]')).not.toBeNull();
      expect(line.querySelector("a")!.getAttribute("href")).toBe(`/conversation/${SESSION}`);
    } finally {
      clear();
    }
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(itemIds(block(page.container, "pri-1"))).toEqual(["ct-101"]);
  } finally {
    await page.unmount();
  }
}, 30_000);

test("with no goal written, its line reads No goal agreed yet beside the dashed flag, and still opens its page", async () => {
  const rows = [row(4, "Calibrate priorities", 1, [task("ct-401", "Flow for feedback", "open", "high")], { session_run: true, session_id: SESSION })];
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    const goal = block(page.container, "pri-4").querySelector("[data-goal-line]") as HTMLAnchorElement;
    expect(goal.getAttribute("data-goal-line")).toBe("none");
    expect(goal.textContent).toBe("No goal agreed yet");
    expect(goal.querySelector('[data-mark="priority.no_goal"] [data-goal-glyph="none"]')!.getAttribute("stroke-dasharray")).toBeTruthy();
    expect(goal.getAttribute("href")).toBe("/priorities/pri-4");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("before a goal is agreed, a row whose only item is its own sleeping session says so on its goal line, and never says nothing is linked", async () => {
  const rows = [row(5, "Huddle summon", 1, [sess("prises", "Huddle summon", "dormant", 1)], { session_run: true, session_id: SESSION })];
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    const b = block(page.container, "pri-5");
    const goal = b.querySelector("[data-goal-line]") as HTMLAnchorElement;
    expect(goal.textContent).toBe("No goal agreed yet");
    expect(goal.getAttribute("href")).toBe("/priorities/pri-5");
    expect(b.querySelector("[data-items-empty]")).toBeNull();
  } finally {
    await page.unmount();
  }
}, 30_000);

test("with none started, the owner's goal line is Start orchestrator: it opens a composer on it and starts nothing", async () => {
  const page = await mount(view());
  try {
    const b = block(page.container, "pri-2");
    expect(b.querySelector("[data-goal-line]")).toBeNull();
    const start = b.querySelector('button[data-act="start-orchestrator"]') as HTMLButtonElement;
    expect(start.textContent).toBe("Start orchestrator");
    const before = Object.keys(useInboxStore.getState().sessions).length;
    await act(async () => { start.click(); });
    const [compose] = useInboxStore.getState().composes;
    expect([compose.mode, compose.initialQuery, compose.context]).toEqual(["dock", undefined, { agentType: "claude_code", launch: { model: "opus" }, start: { priority: "pri-2", orchestrator: true } }]);
    expect(Object.keys(useInboxStore.getState().sessions)).toHaveLength(before);
  } finally {
    useInboxStore.setState({ composes: [] } as any);
    await page.unmount();
  }
}, 30_000);

test("a kept goal with none started keeps its line, its hover offering the start; a closed one's opens it and never offers one", async () => {
  const rows = [
    row(4, "Calibrate priorities", 1, [task("ct-401", "Flow for feedback", "open", "high")], { done_when: DONE_WHEN }),
    row(5, "Huddle summon", 2, [task("ct-501", "Ring", "open", "high")], { session_id: SESSION }),
    row(6, "Shipped", null, [task("ct-601", "Done", "done", "high")], { mine: false, user_id: fixtureId("mate"), owner: "Sam Mate" }),
  ];
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />, EVERYONE_PATH);
  try {
    const kept = block(page.container, "pri-4");
    expect(kept.querySelector("[data-goal-line]")!.textContent).toBe(DONE_WHEN);
    expect(kept.querySelector('[data-goal-actions] [data-act="start-orchestrator"]')).not.toBeNull();
    const closed = block(page.container, "pri-5");
    expect(closed.querySelector('[data-goal-actions] [data-act="discuss"]')!.getAttribute("href")).toContain(`/conversation/${SESSION}`);
    expect(closed.querySelector('[data-act="start-orchestrator"]')).toBeNull();
    expect(block(page.container, "pri-6").querySelector('[data-act="start-orchestrator"], [data-goal-line]')).toBeNull();
  } finally {
    await page.unmount();
  }
}, 30_000);

test("a teammate reads the goal led by the flag, opening the page, and nothing of the session", async () => {
  const page = await mount(view(), EVERYONE_PATH);
  try {
    const b = block(page.container, "pri-3");
    const goal = b.querySelector("[data-goal-line]") as HTMLElement;
    expect(goal.textContent).toBe("The experiment runs weekly on its own");
    expect(goal.querySelector("[data-status-mark]")).toBeNull();
    expect(goal.getAttribute("href")).toBe("/priorities/pri-3");
    expect(b.innerHTML).not.toContain("/conversation/");
  } finally {
    await page.unmount();
  }
}, 30_000);
