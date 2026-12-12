// /priorities mounted in jsdom (test-helpers/prioritiesList.tsx): each priority's items as one flat list
// (components/priorities/Items ItemList): open items ordered by state (needs you, working, idle, not started),
// each line its kind's mark and a link to it; done items folded under "N done"; the first LIST_ITEMS open lines
// and "N more" to the priority's page; a session standing for a task in that task's place; a row with no items;
// the coarse-pointer targets; and the layout the list's width and the screen pick.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesLines.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, TEAM_ID, VIEWER_ID, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
// Radix's focus scope walks the popover with a TreeWalker.
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { default: PrioritiesPage } = await import("./PrioritiesPage");
const { default: PrioritiesRoute } = await import("../../app/priorities/page");
const { LIST_ITEMS } = await import("../../lib/priorityList");
const { HISTORY, HOUR, NOW, ROWS, block, itemIds, listOf, mount, plan, row, seedNeedsYou, sess, states, task, view } = await import("../../test-helpers/prioritiesList");

const line = (b: Element, shortId: string) => b.querySelector(`li[data-item="${shortId}"]`) as HTMLElement;
const href = (b: Element, shortId: string) => line(b, shortId).querySelector("[data-item-link]")!.getAttribute("href");
const meta = (b: Element, shortId: string) => line(b, shortId).querySelector("[data-item-meta]")!.textContent;
const doneToggle = (b: Element) => b.querySelector("[data-items-done]") as HTMLButtonElement | null;
const doneIds = (b: Element) => [...b.querySelectorAll("[data-items-done-list] li[data-item]")].map((li) => li.getAttribute("data-item"));
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });

test("a priority's items are one list ordered by state, each line its kind's mark and a link to it", async () => {
  const r = row(50, "Every kind", 1, [
    task("ct-5002", "Not started yet", "open", "high"),
    sess("nap5", "Napping session", "dormant", 1),
    plan("pl-501", "The rollout plan", 2, 5, { last_active_at: NOW - 2 * HOUR }),
    sess("wrk5", "Working session", "working", 0),
    sess("ask5", "Asking session", "needs_you", 3),
    task("ct-5003", "Shipped already", "done", "high"),
  ]);
  const unseed = seedNeedsYou("ask5");
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-50");
    // Needs you, working, idle (newest first: the session an hour ago, the plan two), not started; the done one folded.
    expect(states(b)).toEqual({ jx7ask5: "needs_you", jx7wrk5: "working", jx7nap5: "idle", "pl-501": "idle", "ct-5002": "unstarted" });
    expect(itemIds(b)).toEqual(["jx7ask5", "jx7wrk5", "jx7nap5", "pl-501", "ct-5002"]);
    expect(itemIds(b).map((id) => line(b, id).getAttribute("data-kind"))).toEqual(["session", "session", "session", "plan", "task"]);
    // Each line opens what it is: a session its conversation, a task its page, a plan its page.
    expect(href(b, "jx7wrk5")).toBe(`/conversation/${fixtureId("wrk5")}`);
    expect(href(b, "jx7ask5")).toBe(`/conversation/${fixtureId("ask5")}`);
    expect(href(b, "ct-5002")).toBe("/tasks/ct-5002");
    expect(href(b, "pl-501")).toBe("/plans/pl-501");
    // Marks: a session's inbox mark, a task's status icon, the plan glyph.
    expect(line(b, "jx7wrk5").querySelector('[data-status-mark="working"]')).not.toBeNull();
    expect(line(b, "ct-5002").querySelector('[data-task-status="open"]')).not.toBeNull();
    expect(line(b, "pl-501").querySelector('[data-mark="entity.plan"]')).not.toBeNull();
    // What each says of itself: a session its state and age, an open critical task so and its status, a plan its progress.
    expect(meta(b, "jx7ask5")).toBe("Needs you · 3h ago");
    expect(meta(b, "ct-5002")).toBe("CriticalOpen");
    expect(meta(b, "pl-501")).toBe("2/5");
    expect(line(b, "jx7wrk5").querySelector("[data-item-title]")!.textContent).toBe("Working session");
  } finally {
    await page.unmount();
    unseed();
  }
}, 60_000);

test("done items fold under \"N done\", closed by default; a press opens them in place, newest first, and closes them again", async () => {
  const id = fixtureId("filed5");
  // The inbox has filed this one away (Closed): its line draws the inbox's mark and word.
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [id]: { _id: id, title: "Filed session", message_count: 4, updated_at: NOW, inbox_dismissed_at: NOW } } }));
  const r = row(51, "Folds", 1, [
    task("ct-5101", "Still open", "open", "medium"),
    task("ct-5102", "Closed a day ago", "done", "high", { last_active_at: NOW - 24 * HOUR }),
    sess("filed5", "Filed session", "idle", 1),
    sess("gone5", "Killed session", "killed", 30),
  ]);
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-51");
    expect(itemIds(b)).toEqual(["ct-5101"]);
    const toggle = doneToggle(b)!;
    expect(toggle.textContent).toBe("3 done");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(b.querySelector("[data-items-done-list]")).toBeNull();
    await press(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(doneIds(b)).toEqual(["jx7file", "ct-5102", "jx7gone"]);
    expect(line(b, "jx7file").getAttribute("data-state")).toBe("done");
    expect(line(b, "jx7file").querySelector('[data-status-mark="killed"]')).not.toBeNull();
    expect(meta(b, "jx7file")).toMatch(/^Closed · /);
    await press(toggle);
    expect(b.querySelector("[data-items-done-list]")).toBeNull();
  } finally {
    await page.unmount();
    useInboxStore.setState((s: any) => {
      const { [id]: _, ...rest } = s.sessions;
      return { sessions: rest };
    });
  }
}, 60_000);

test("the list draws a row's first LIST_ITEMS open items, then \"N more\" to the priority's page", async () => {
  expect(LIST_ITEMS).toBe(5);
  const many = row(52, "Many", 1, Array.from({ length: 8 }, (_, i) => task(`ct-52${i}`, `Task ${i}`, "open", "medium", { last_active_at: NOW - i * HOUR })));
  const five = row(53, "Five", 2, Array.from({ length: 5 }, (_, i) => task(`ct-53${i}`, `Task ${i}`, "open", "medium", { last_active_at: NOW - i * HOUR })));
  const page = await mount(view({ rows: [many, five, ...ROWS] }));
  try {
    const b = block(page.container, "pri-52");
    expect(itemIds(b)).toEqual(["ct-520", "ct-521", "ct-522", "ct-523", "ct-524"]);
    const more = b.querySelector("[data-items-more]") as HTMLAnchorElement;
    expect(more.textContent).toBe("3 more");
    expect(more.getAttribute("href")).toBe("/priorities/pri-52");
    // Exactly five: all drawn, no "more".
    expect(itemIds(block(page.container, "pri-53"))).toHaveLength(5);
    expect(block(page.container, "pri-53").querySelector("[data-items-more]")).toBeNull();
    // The fixtures' ship flow: six open (the plan among them) and one closed session; "more" counts only open ones.
    const ship = block(page.container, "pri-2");
    expect(itemIds(ship)).toEqual(["jx7driv", "jx7revi", "ct-201", "pl-1075", "ct-202"]);
    expect(ship.querySelector("[data-items-more]")!.textContent).toBe("1 more");
    expect(doneToggle(ship)!.textContent).toBe("1 done");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a task a session stands for is that session's line, naming the task; no line of its own", async () => {
  const r = row(54, "Stand-ins", 1, [
    sess("stand1", "Building the grader", "working", 0, { task: "ct-6001", task_status: "in_progress", task_priority: "high" }),
    task("ct-6002", "Another task", "open", "medium"),
  ]);
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-54");
    expect(itemIds(b)).toEqual(["jx7stan", "ct-6002"]);
    expect(b.querySelector('li[data-item="ct-6001"]')).toBeNull();
    const stands = line(b, "jx7stan").querySelector("[data-item-meta] [data-stands-for]")!;
    expect(stands.getAttribute("data-stands-for")).toBe("ct-6001");
    expect(stands.textContent).toBe("ct-6001");
    // The line still opens the session, and only one line names the task.
    expect(href(b, "jx7stan")).toBe(`/conversation/${fixtureId("stand1")}`);
    expect(b.querySelectorAll('[data-stands-for="ct-6001"]')).toHaveLength(1);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a row with no items says so; one whose items the list cut links to its page, which has them all", async () => {
  const empty = row(55, "Nothing yet", 1, []);
  const cut = row(56, "A cut priority", 2, [], { mine: false, user_id: "someone-else", owner: "Sam Teammate", person_pos: null, rank_source: null, items_cut: true });
  const partial = row(57, "A partial priority", 3, [task("ct-5701", "The one it kept", "open", "high")], { items_partial: true });
  const page = await mount(view({ rows: [empty, cut, partial] }));
  try {
    const e = block(page.container, "pri-55");
    expect(e.querySelector("[data-items-empty]")!.textContent).toBe("Nothing linked yet");
    expect(e.querySelector("[data-items], [data-items-more], [data-items-done]")).toBeNull();
    const c = block(page.container, "pri-56").querySelector("[data-items-more]")!;
    expect(c.textContent).toBe("Its items are on its page");
    expect(c.getAttribute("href")).toBe("/priorities/pri-56");
    expect(block(page.container, "pri-56").querySelector("[data-items-empty]")).toBeNull();
    const p = block(page.container, "pri-57");
    expect(itemIds(p)).toEqual(["ct-5701"]);
    expect(p.querySelector("[data-items-more]")!.textContent).toBe("More on its page");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a workflow run's line draws its inbox's mark, an error in Needs You included, and reads as what it works on", async () => {
  const id = fixtureId("wferror");
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [id]: { _id: id, title: "Review · ct-9001 tidy", message_count: 4, status: "completed", updated_at: NOW - 10 * 60_000, last_turn_at: NOW - 11 * 60_000, user_id: VIEWER_ID, thread_state_status: "blocked", thread_state_at: NOW - 10 * 60_000, pending_api_error: "rate limited", pending_api_error_kind: "usage_limit" } } }));
  const r = row(16, "Runs", 1, [sess("wferror", "Review · ct-9001 tidy", "idle", 1, { workflow: true })]);
  const page = await mount(view({ rows: [r] }));
  try {
    const item = line(block(page.container, "pri-16"), "jx7wfer");
    expect(item.getAttribute("data-state")).toBe("needs_you");
    expect(item.querySelector('[data-status-mark="error"]')).not.toBeNull();
    expect(item.querySelector("[data-item-meta]")!.textContent).toMatch(/^Error · /);
    // A workflow step's title names what it works on, never its id.
    expect(item.querySelector("[data-item-title]")!.textContent).toBe("Review: tidy");
  } finally {
    await page.unmount();
    useInboxStore.setState((s: any) => {
      const { [id]: _, ...rest } = s.sessions;
      return { sessions: rest };
    });
  }
}, 60_000);

test("a dropped task is struck through; a done one is quiet", async () => {
  const r = row(13, "Tasks", 1, [task("ct-8101", "Dropped idea", "dropped", "medium"), task("ct-8102", "Finished work", "done", "medium", { last_active_at: NOW - 3 * HOUR })]);
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-13");
    await press(doneToggle(b)!);
    expect(doneIds(b)).toEqual(["ct-8101", "ct-8102"]);
    expect(doneIds(b).map((id) => line(b, id).querySelector("[data-task-status]")!.getAttribute("data-task-status"))).toEqual(["dropped", "done"]);
    expect(line(b, "ct-8101").querySelector("[data-item-title]")!.className).toContain("line-through");
    expect(line(b, "ct-8102").querySelector("[data-item-title]")!.className).not.toContain("line-through");
    expect(line(b, "ct-8102").querySelector("[data-item-title]")!.className).toContain("text-sol-text-dim");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("under a coarse pointer every control on the list is a 44px target, at every layout; each item line is one whole target whose title wraps on a phone or a touch screen", async () => {
  // A size of 44px or more (h-11, size-11, min-h-11) at every pointer, or one a coarse pointer gets: its own, 12px above and below a
  // 20px line, or a 44px ::after press area.
  const sized = /(?:^|\s)(?:size-11|h-11|min-h-11)(?:\s|$)|\[@media\(pointer:coarse\)\]:(?:h-11|min-h-11|size-11|py-3|after:)/;
  // A link or button inside a 44px row counts only when it stretches to the row's full height.
  const inTallRow = (el: Element) => /(?:^|\s)self-stretch(?:\s|$)/.test(el.className) && !!el.parentElement?.closest("li")?.className.includes("[@media(pointer:coarse)]:min-h-11");
  // The rows' hover actions are a mouse's alone: a coarse pointer never draws them (the ⋯ holds every one).
  const mouseOnly = (el: Element) => !!el.closest("[data-row-actions], [data-timeline-actions]")?.className.includes("[@media(pointer:coarse)]:hidden");
  for (const layout of ["wide", "phone"] as const) {
    const page = await mount(view({ rows: ROWS, layout }));
    try {
      // Open a done fold, so its lines are in the count too.
      await press(doneToggle(block(page.container, "pri-2"))!);
      const controls = [...page.container.querySelectorAll("a[href], button, [role=button]")];
      expect(controls.length).toBeGreaterThan(30);
      const small = controls.filter((el) => !sized.test(el.className) && !inTallRow(el) && !mouseOnly(el)).map((el) => el.outerHTML.slice(0, 120));
      expect(small.join("\n")).toBe("");
      // Each line's link fills its row; its title wraps to two lines under a coarse pointer.
      const lines = [...page.container.querySelectorAll("li[data-item]")];
      expect(lines.length).toBeGreaterThan(10);
      for (const li of lines) {
        expect(li.className.split(" ")).toContain("[@media(pointer:coarse)]:min-h-11");
        expect(li.querySelector("[data-item-link]")!.className.split(" ")).toContain("self-stretch");
        expect(li.querySelector("[data-item-title]")!.className).toContain("[@media(pointer:coarse)]:line-clamp-2");
      }
    } finally {
      await page.unmount();
    }
  }
}, 60_000);

test("a narrow window takes the desktop layout on a touch screen at least 900px wide (Daylight), and the phone layout otherwise", async () => {
  answers["priorities:list"] = listOf(ROWS);
  answers["priorities:history"] = HISTORY;
  const realMatch = window.matchMedia;
  const realWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
  const layoutWith = async (tablet: boolean) => {
    (window as any).matchMedia = (q: string) => ({ ...realMatch(q), matches: tablet && q === "(pointer: coarse) and (min-width: 900px)" });
    const page = await mount(<PrioritiesPage />);
    try {
      return page.container.querySelector("[data-priorities]")?.getAttribute("data-layout");
    } finally {
      await page.unmount();
    }
  };
  try {
    expect(await layoutWith(true)).toBe("wide");
    expect(await layoutWith(false)).toBe("phone");
  } finally {
    (window as any).matchMedia = realMatch;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: realWidth });
  }
}, 60_000);

test("the route shows the feature-off landing while no workspace has Priorities on, and the list while any does", async () => {
  const teams = (other: boolean) => useInboxStore.getState().syncTable("teams", [
    { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: false } },
    { _id: "team-other", name: "Other", role: "member", features: { priorities: other } },
  ] as any);
  teams(false);
  const page = await mount(<PrioritiesRoute />);
  try {
    expect(page.container.querySelector("[data-priorities]")).toBeNull();
    expect(page.text()).not.toContain("No priorities yet");
  } finally {
    await page.unmount();
  }
  // The active workspace has it off, another has it on: the page lists every workspace, so it shows.
  teams(true);
  answers["priorities:list"] = listOf([]);
  const shown = await mount(<PrioritiesRoute />);
  try {
    expect(shown.text()).toContain("No priorities yet");
  } finally {
    await shown.unmount();
  }
}, 60_000);
