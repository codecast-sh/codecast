// A session-run priority's goal brief and the Evaluating section on
// /priorities (ct-111523), mounted in jsdom over the list's fixtures. Proves:
// the goal line says the brief when one is written, else the done condition,
// else "No goal agreed yet"; an evaluating priority leaves the ranked list for
// an Evaluating section after it (no rank, no drag handle: an empty ring in the
// rank's place), with its work, the goal's flag filled and "in <time>" or "check due" at the
// line's end; the section is absent while none is evaluating; and its owner's
// ⋯ offers Mark done and Close, never Snooze, Stash or Merge.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityEvaluating.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { act } = (await import("react")) as any;
const { DAY, HISTORY, NOW, block, itemIds, mount, order, row, sess, task } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");

const SESSION = fixtureId("prises");
const DONE_WHEN = "Every change lands on main and deploys with no one watching, for a week of real use";
const BRIEF = "Changes land on main and deploy without GitHub";
const run = { session_run: true, session_id: SESSION, done_when: DONE_WHEN };

const view = (rows: unknown[]) => <PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />;
const goalLine = (el: HTMLElement, id: string) => block(el, id).querySelector("[data-goal-line]") as HTMLAnchorElement;
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: k, bubbles: true })); });
const menuActs = () => [...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"));

test("the goal line says the brief, else the done condition, else No goal agreed yet; the brief's hover holds the condition whole", async () => {
  const rows = [
    row(1, "Deploys as one system", 1, [task("ct-101", "Auto-deploy", "open", "high")], { ...run, goal_brief: BRIEF }),
    row(2, "Eval suite", 2, [task("ct-201", "Runnable evals", "open", "high")], run),
    row(3, "Calibrate", 3, [task("ct-301", "Feedback flow", "open", "high")], { session_run: true, session_id: SESSION }),
  ];
  const page = await mount(view(rows));
  try {
    const brief = goalLine(page.container, "pri-1");
    expect(brief.querySelector("[data-goal-text]")!.textContent).toBe(BRIEF);
    expect(brief.querySelector("[data-goal-text]")!.getAttribute("title")).toBe(DONE_WHEN);
    expect(brief.querySelector('[data-goal-glyph="defined"]')).not.toBeNull();
    expect(goalLine(page.container, "pri-2").querySelector("[data-goal-text]")!.textContent).toBe(DONE_WHEN);
    expect(goalLine(page.container, "pri-3").textContent).toBe("No goal agreed yet");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("an evaluating priority leaves the ranked list for the Evaluating section after it: no rank, its work, the hourglass and when it is next checked", async () => {
  const rows = [
    row(1, "Deploys as one system", 1, [task("ct-101", "Auto-deploy", "open", "high")], run),
    row(2, "Huddle summon", null, [sess("ringer", "Polish the ring", "working", 1)], { ...run, goal_brief: BRIEF, status: "evaluating", check_at: NOW + 2 * DAY + 60_000 }),
    row(3, "Fewer stale cards", null, [], { ...run, status: "evaluating", check_at: NOW - 60_000 }),
  ];
  const page = await mount(view(rows));
  try {
    const list = page.container.querySelector("[data-priority-list]") as HTMLElement;
    const section = page.container.querySelector("[data-evaluating-priorities]") as HTMLElement;
    expect(order(list)).toEqual(["pri-1"]);
    // The soonest check first.
    expect(order(section)).toEqual(["pri-3", "pri-2"]);
    expect(section.querySelector("[data-evaluating-header]")!.textContent).toBe("Evaluating2");
    // After the ranked list, before anything else.
    expect(list.compareDocumentPosition(section) & 4).toBeTruthy();

    const b = block(page.container, "pri-2");
    expect(b.getAttribute("data-status")).toBe("evaluating");
    expect(b.querySelector("[data-rank]")).toBeNull();
    expect(b.querySelector("[data-rank-handle]")).toBeNull();
    // The rank's disc as an empty ring in its place, the evaluating mark.
    expect(b.querySelector('[data-priority-head] [data-mark="priority.evaluating"] [data-evaluating-ring]')).not.toBeNull();
    expect(block(page.container, "pri-1").querySelector("[data-evaluating-ring]")).toBeNull();
    expect(b.querySelector("[data-past]")).toBeNull();
    expect(itemIds(b)).toEqual(["jx7ring"]);
    const line = goalLine(page.container, "pri-2");
    expect(line.getAttribute("data-evaluating")).toBe("true");
    // The goal's own flag, filled.
    const flag = line.querySelector('[data-mark="priority.evaluating"] [data-goal-glyph="evaluating"]')!;
    expect(flag.getAttribute("fill")).toBe("currentColor");
    expect(flag.classList.contains("lucide-flag")).toBe(true);
    expect(line.querySelector("[data-goal-glyph='defined']")).toBeNull();
    expect(line.querySelector("[data-check-at]")!.textContent).toBe("in 2d");
    expect(goalLine(page.container, "pri-3").querySelector("[data-check-at]")!.textContent).toBe("check due");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("an evaluating priority with no check set shows no time; with none evaluating the section is absent", async () => {
  const page = await mount(view([
    row(1, "Deploys", 1, [task("ct-101", "Auto-deploy", "open", "high")], run),
    row(2, "Huddle", null, [], { ...run, status: "evaluating", check_at: null }),
  ]));
  try {
    expect(goalLine(page.container, "pri-2").querySelector("[data-check-at]")).toBeNull();
  } finally {
    await page.unmount();
  }
  const none = await mount(view([row(1, "Deploys", 1, [task("ct-101", "Auto-deploy", "open", "high")], run)]));
  try {
    expect(none.container.querySelector("[data-evaluating-priorities]")).toBeNull();
  } finally {
    await none.unmount();
  }
}, 30_000);

test("only evaluating priorities: the section draws, never the No priorities match state", async () => {
  const page = await mount(view([row(2, "Huddle", null, [], { ...run, status: "evaluating", check_at: NOW + 40 * 60_000 })]));
  try {
    expect(page.container.querySelector("[data-evaluating-priorities]")).not.toBeNull();
    expect(page.container.textContent).not.toContain("No priorities match");
    expect(goalLine(page.container, "pri-2").querySelector("[data-check-at]")!.textContent).toBe("in 40m");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("Evaluating and History fold under their headers as a Stashed fold does, drawn alike", async () => {
  const page = await mount(view([
    row(1, "Deploys", 1, [task("ct-101", "Auto-deploy", "open", "high")], run),
    row(2, "Huddle", null, [], { ...run, status: "evaluating", check_at: NOW + DAY }),
    row(4, "Fix laptop load", null, [task("ct-41", "Crash fix", "done", "high")], { status: "done", done_at: Date.now() - 3_600_000 }),
  ]));
  const c = page.container;
  const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });
  try {
    const evaluating = c.querySelector("[data-evaluating-header]") as HTMLButtonElement;
    const history = c.querySelector("[data-timeline-header]") as HTMLButtonElement;
    // Open at first, each a button inside its section's heading, the same classes as each other.
    expect([evaluating.tagName, evaluating.getAttribute("aria-expanded"), history.getAttribute("aria-expanded")]).toEqual(["BUTTON", "true", "true"]);
    expect(evaluating.parentElement!.getAttribute("role")).toBe("heading");
    expect(evaluating.className).toBe(history.className);
    expect(c.querySelector('[data-priority="pri-2"]')).not.toBeNull();
    expect(c.querySelector('[data-timeline-entry="pri-4"]')).not.toBeNull();

    await click(evaluating);
    await click(history);
    expect([evaluating.getAttribute("aria-expanded"), history.getAttribute("aria-expanded")]).toEqual(["false", "false"]);
    expect(c.querySelector('[data-priority="pri-2"]')).toBeNull();
    expect(c.querySelector('[data-timeline-entry="pri-4"]')).toBeNull();
    // The headers stay, with Evaluating's count.
    expect(evaluating.textContent).toBe("Evaluating1");

    await click(evaluating);
    expect(c.querySelector('[data-priority="pri-2"]')).not.toBeNull();
  } finally {
    await page.unmount();
  }
}, 30_000);

test("its owner's ⋯ on an evaluating row offers Mark done and Close, and no ranked moves", async () => {
  const page = await mount(view([
    row(1, "Deploys", 1, [task("ct-101", "Auto-deploy", "open", "high")], run),
    row(2, "Huddle", null, [], { ...run, status: "evaluating", check_at: NOW + DAY }),
  ]));
  try {
    await key(block(page.container, "pri-2").querySelector('[data-priority-menu="pri-2"]')!, "Enter");
    const acts = menuActs();
    expect(acts).toContain("mark-done");
    expect(acts).toContain("close");
    expect(acts).not.toContain("snooze");
    expect(acts).not.toContain("stash");
    expect(acts).not.toContain("merge");
    expect(acts).not.toContain("restore");
  } finally {
    await page.unmount();
  }
}, 30_000);
