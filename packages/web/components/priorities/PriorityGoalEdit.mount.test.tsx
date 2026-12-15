// A priority's goal is written where the page says it is missing (ct-111512).
// The owner opens a priority a session runs that has no goal yet: its Goal
// section reads "No goal agreed yet". Pressing that line (or the section's own
// edit control) opens a text field in place; typing the goal and leaving the
// field shows it on the page at once (the store's row) and rides dispatch to
// the server with the words typed. A teammate's priority stays read-only.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityGoalEdit.mount.test.tsx
import { afterAll, beforeEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const { act } = (await import("react")) as any;
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { default: PriorityPage } = await import("./PriorityPage");
const { calls, days, press, row, rows, stored, task, tick, typeInto, resetPriorities } = await import("../../test-helpers/priorityControls");
beforeEach(() => resetPriorities());
afterAll(() => (useInboxStore.getState() as any)._clearRuntimeBindings?.());

const inRouter = (node: React.ReactNode, path: string) => mountSurface(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
const detail = (r: any) => ({ ...r, other_sessions: [], shipped_sessions: [], correction_pending: false, corrections: [] });
const field = (scope: Element) => scope.querySelector("textarea, input[type='text'], input:not([type]), [contenteditable='true']") as HTMLTextAreaElement | HTMLInputElement | null;
const GOAL = "Every eval request is answered within a day";

test("the owner writes a missing goal on the priority's page", async () => {
  const r2 = row(2, "One simple ship flow", 2, [task("ct-201", "Auto-deploy from main", "open", "high")], { session_run: true, done_when: undefined });
  useInboxStore.getState().syncTable("priorities", [r2] as any, { isDelta: true });
  answers["priorities:show"] = detail(r2);
  answers["priorities:history"] = { days, lanes: [] };
  const page = await inRouter(<PriorityPage id="pri-2" />, "/priorities/pri-2");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-goal]"));
    const section = () => page.container.querySelector("[data-priority-goal]")!;
    expect(section().getAttribute("data-priority-goal")).toBe("none");

    // Press where the page says the goal is missing; failing that, the section's own control.
    let input = field(section());
    if (!input) {
      const empty = section().querySelector("[data-goal-empty]");
      if (empty) await press(empty);
      input = field(section());
    }
    if (!input) {
      const control = section().querySelector("button, [role='button']");
      if (control) await press(control);
      input = field(section());
    }
    expect(input, "the Goal section offers no way to write the goal: \"No goal agreed yet\" is plain text").not.toBeNull();

    await typeInto(input!, GOAL);
    await act(async () => {
      input!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
      input!.dispatchEvent(new window.FocusEvent("blur"));
      input!.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true }));
    });
    await tick();

    // Painted from the store at once, then sent with the words typed.
    expect(stored("pri-2")?.done_when).toBe(GOAL);
    expect(section().getAttribute("data-priority-goal")).toBe("defined");
    expect(section().textContent).toContain(GOAL);
    for (let i = 0; i < 50 && !calls.some(([, a]) => JSON.stringify(a).includes(GOAL)); i++) await tick();
    expect(calls.some(([, a]) => JSON.stringify(a).includes(GOAL))).toBe(true);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a teammate's priority shows its goal with no way to write it", async () => {
  const r4 = { ...rows()[3], session_run: true, done_when: undefined };
  useInboxStore.getState().syncTable("priorities", [r4] as any, { isDelta: true });
  answers["priorities:show"] = detail(r4);
  answers["priorities:history"] = { days, lanes: [] };
  const page = await inRouter(<PriorityPage id="pri-4" />, "/priorities/pri-4");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-goal]"));
    const section = page.container.querySelector("[data-priority-goal]")!;
    const empty = section.querySelector("[data-goal-empty]");
    if (empty) await press(empty);
    expect(field(section)).toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the list's \"No goal agreed yet\" lands on the page writing the goal; Escape leaves it unwritten and sends nothing", async () => {
  const r2 = row(2, "One simple ship flow", 2, [task("ct-201", "Auto-deploy from main", "open", "high")], { session_run: true, done_when: undefined });
  useInboxStore.getState().syncTable("priorities", [r2] as any, { isDelta: true });
  answers["priorities:show"] = detail(r2);
  answers["priorities:history"] = { days, lanes: [] };
  const page = await inRouter(<PriorityPage id="pri-2" />, "/priorities/pri-2?goal=edit");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-goal] [data-goal-input]"));
    const input = page.container.querySelector("[data-goal-input]") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);
    await typeInto(input, GOAL);
    await act(async () => { input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await tick();
    expect(page.container.querySelector("[data-goal-input]")).toBeNull();
    expect(stored("pri-2")?.done_when).toBeUndefined();
    expect(calls.some(([, a]) => JSON.stringify(a).includes(GOAL))).toBe(false);
  } finally {
    await page.unmount();
  }
}, 60_000);
