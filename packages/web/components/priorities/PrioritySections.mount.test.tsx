// A priority's Done and Polish milestones behind the Filter menu's Show rows
// (components/priorities/PrioritiesToolbar, PriorityBlock Milestones),
// mounted in jsdom over the list's fixtures. Proves: a Show row's press
// leaves the menu open on that same option, so the next press acts again;
// the milestones it adds are drawn inline after the open ones and the open
// ones keep their elements (never remounted) as Show turns on and off.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritySections.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { DAY, NOW, block, mount, row, step, view } = await import("../../test-helpers/prioritiesList");

const r = row(21, "Sections", 1, [
  step("s1", "Open one", "critical"),
  step("s2", "Landed one", "critical", true, { done_at: NOW - DAY }),
  step("p1", "Polish open", "polish"),
], { links: [] });

afterEach(() => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: undefined } } })));

const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const option = (id: string) => document.querySelector(`[data-filter-option="${id}"]`) as HTMLElement;
const drawn = (b: Element) => [...b.querySelectorAll("li[data-milestone]")].map((li) => li.getAttribute("data-milestone"));

test("a Show row's press keeps the menu open on that option, and the next press turns it off again", async () => {
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-21");
    expect(drawn(b)).toEqual(["s1"]);
    await act(async () => { page.container.querySelector("[data-filter-menu]")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    // Each Show row counts what it would add.
    expect(option("show:done").querySelector("[data-filter-count]")!.textContent).toBe("1");
    expect(option("show:polish").querySelector("[data-filter-count]")!.textContent).toBe("1");
    const done = option("show:done");
    await press(done);
    expect(option("show:done")).toBe(done);
    expect(done.getAttribute("aria-checked")).toBe("true");
    expect(drawn(b)).toEqual(["s1", "s2"]);
    await press(done);
    expect(done.getAttribute("aria-checked")).toBe("false");
    expect(drawn(b)).toEqual(["s1"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the open milestones keep their elements as Done and Polish turn on and off", async () => {
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-21");
    const open = b.querySelector('li[data-milestone="s1"]');
    await act(async () => { page.container.querySelector("[data-filter-menu]")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await press(option("show:polish"));
    expect(drawn(b)).toEqual(["s1", "p1"]);
    await press(option("show:done"));
    expect(drawn(b)).toEqual(["s1", "p1", "s2"]);
    const polish = b.querySelector('li[data-milestone="p1"]');
    await press(option("show:done"));
    expect(drawn(b)).toEqual(["s1", "p1"]);
    expect(b.querySelector('li[data-milestone="s1"]')).toBe(open);
    expect(b.querySelector('li[data-milestone="p1"]')).toBe(polish);
  } finally {
    await page.unmount();
  }
}, 60_000);
