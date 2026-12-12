// /priorities mounted in jsdom (test-helpers/prioritiesList.tsx): each priority's items as one flat list
// (components/priorities/Items ItemList): open items ordered by state (needs you, working, idle, not started),
// each line its kind's mark and a link to it, saying only its age (a plan its progress); one fold line with
// "N done" and "N low priority", each opening its own list; the first LIST_ITEMS open lines and "N more" to the
// priority's page; a session standing for a task in that task's place; a row with no items; the coarse-pointer
// targets; and the layout the list's width and the screen pick.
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
const { DAY, HISTORY, HOUR, NOW, ROWS, block, itemIds, listOf, mount, plan, row, seedNeedsYou, sess, states, task, view } = await import("../../test-helpers/prioritiesList");

const line = (b: Element, shortId: string) => b.querySelector(`li[data-item="${shortId}"]`) as HTMLElement;
const href = (b: Element, shortId: string) => line(b, shortId).querySelector("[data-item-link]")!.getAttribute("href");
const meta = (b: Element, shortId: string) => line(b, shortId).querySelector("[data-item-meta]")!.textContent;
const doneToggle = (b: Element) => b.querySelector("[data-items-done]") as HTMLButtonElement | null;
const doneIds = (b: Element) => [...b.querySelectorAll("[data-items-done-list] li[data-item]")].map((li) => li.getAttribute("data-item"));
const lowToggle = (b: Element) => b.querySelector("[data-items-low-fold]") as HTMLButtonElement | null;
const lowIds = (b: Element) => [...b.querySelectorAll("[data-items-low] li[data-item]")].map((li) => li.getAttribute("data-item"));
const openIds = (b: Element) => [...b.querySelectorAll("[data-items-open] li[data-item]")].map((li) => li.getAttribute("data-item"));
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
    // What each says of itself: a session and a task their age, a plan its progress; the mark carries the state.
    expect(meta(b, "jx7ask5")).toBe("3h ago");
    expect(meta(b, "ct-5002")).toBe("1d ago");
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
    task("ct-5101", "Still open", "open", "high"),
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
    // The mark says it is closed; the line says only how long ago it was last active.
    expect(meta(b, "jx7file")).toBe("1h ago");
    // No low-priority tasks: the fold line holds "N done" alone.
    expect(lowToggle(b)).toBeNull();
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

test("one fold line: \"2 done, 3 low priority\"; each count opens its own list, low lines quiet; a needs-you session is never folded", async () => {
  const r = row(58, "Folds both", 1, [
    // A session standing for a medium task is still a session: it is never low priority.
    sess("ask58", "Asking session", "needs_you", 1, { task: "ct-5899", task_status: "in_progress", task_priority: "medium" }),
    task("ct-5801", "The critical one", "open", "high"),
    task("ct-5802", "Medium polish", "open", "medium", { last_active_at: NOW - HOUR }),
    task("ct-5803", "Low polish", "open", "low", { last_active_at: NOW - 3 * HOUR }),
    task("ct-5804", "Medium in flight", "in_progress", "medium"),
    // Done items list newest first by the age their line shows, a task's making.
    task("ct-5805", "Made a week ago", "done", "medium", { last_active_at: NOW - 24 * HOUR, created_at: NOW - 7 * DAY }),
    task("ct-5806", "Made this morning", "done", "high", { last_active_at: NOW - 60_000, created_at: NOW - 3 * HOUR }),
  ]);
  const unseed = seedNeedsYou("ask58");
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-58");
    expect(openIds(b)).toEqual(["jx7ask5", "ct-5801"]);
    expect(line(b, "jx7ask5").getAttribute("data-state")).toBe("needs_you");
    // One line, two counts, each its own button; both closed.
    const fold = b.querySelector("[data-items-fold]")!;
    expect(fold.textContent).toBe("2 done,3 low priority");
    const done = doneToggle(b)!;
    const low = lowToggle(b)!;
    expect(fold.contains(done) && fold.contains(low)).toBe(true);
    expect(done.textContent).toBe("2 done");
    expect(low.textContent).toBe("3 low priority");
    expect([done.getAttribute("aria-expanded"), low.getAttribute("aria-expanded")]).toEqual(["false", "false"]);
    expect(b.querySelector("[data-items-low], [data-items-done-list]")).toBeNull();
    // The low count opens the low list alone; its lines are quiet.
    await press(low);
    expect(low.getAttribute("aria-expanded")).toBe("true");
    expect(lowIds(b).sort()).toEqual(["ct-5802", "ct-5803", "ct-5804"]);
    for (const id of lowIds(b)) {
      expect(line(b, id!).hasAttribute("data-quiet")).toBe(true);
      expect(line(b, id!).querySelector("[data-item-title]")!.className).toContain("text-sol-text-dim");
    }
    expect(b.querySelector("[data-items-done-list]")).toBeNull();
    // The done count opens the done list, newest first; its lines are not quiet.
    await press(done);
    expect(doneIds(b)).toEqual(["ct-5806", "ct-5805"]);
    expect(line(b, "ct-5806").hasAttribute("data-quiet")).toBe(false);
    expect(lowIds(b)).toHaveLength(3);
    // Each closes on its own.
    await press(low);
    expect(b.querySelector("[data-items-low]")).toBeNull();
    expect(doneIds(b)).toHaveLength(2);
    // Open lines are never quiet.
    expect(line(b, "ct-5801").hasAttribute("data-quiet")).toBe(false);
  } finally {
    await page.unmount();
    unseed();
  }
}, 60_000);

test("a row with only low-priority open tasks draws no open lines and folds them, the count carrying the chevron", async () => {
  const r = row(59, "Only low", 1, [task("ct-5901", "Medium one", "open", "medium"), task("ct-5902", "Low one", "open", "low")]);
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-59");
    expect(openIds(b)).toEqual([]);
    expect(b.querySelector("[data-items-empty]")).toBeNull();
    expect(doneToggle(b)).toBeNull();
    const low = lowToggle(b)!;
    expect(low.textContent).toBe("2 low priority");
    expect(low.querySelector("svg")).not.toBeNull();
    await press(low);
    expect(lowIds(b)).toEqual(["ct-5901", "ct-5902"]);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a line says only its age (a session's last activity, a task's making) or a plan's progress: no status words", async () => {
  // Five open lines: all drawn (LIST_ITEMS).
  const r = row(60, "Meta", 1, [
    sess("idle60", "Idle session", "dormant", 5),
    sess("ask60", "Asking session", "needs_you", 2),
    task("ct-6001", "Critical task", "open", "urgent", { created_at: NOW - 3 * 24 * HOUR, last_active_at: NOW - 60_000 }),
    task("ct-6002", "Started task", "in_progress", "high", { created_at: NOW - 2 * HOUR }),
    plan("pl-601", "A plan", 5, 6),
  ]);
  const unseed = seedNeedsYou("ask60");
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-60");
    expect(meta(b, "jx7idle")).toBe("5h ago");
    expect(meta(b, "jx7ask6")).toBe("2h ago");
    // A task's age counts from its making, not its last activity.
    expect(meta(b, "ct-6001")).toBe("3d ago");
    expect(meta(b, "ct-6002")).toBe("2h ago");
    expect(meta(b, "pl-601")).toBe("5/6");
    const all = [...b.querySelectorAll("[data-item-meta]")].map((m) => m.textContent).join("|");
    for (const word of ["Needs you", "Working", "Idle", "Shipped", "Critical", "Open", "In progress", "Dormant"]) expect(all).not.toContain(word);
    expect(b.querySelector("[data-critical], [data-stands-for]")).toBeNull();
  } finally {
    await page.unmount();
    unseed();
  }
}, 60_000);

test("a session whose change is shipping draws the Shipping folder's line (words and bar) beside its title; other lines draw none", async () => {
  const id = fixtureId("ship61");
  // The rail's Shipping row (components/__tests__/railActivitySections): a parked session whose live change run is in CI.
  useInboxStore.setState((s: any) => ({
    sessions: { ...s.sessions, [id]: {
      _id: id, session_id: "s-ship61", agent_type: "claude_code", title: "Shipping session", user_id: VIEWER_ID, owned_by_me: true, status: "active",
      message_count: 6, updated_at: NOW - 5 * 60_000, agent_status_updated_at: NOW - 5 * 60_000, started_at: NOW - 30 * 60_000, last_heartbeat: NOW - 5_000,
      is_idle: true, has_pending: false, is_connected: true, agent_status: "dormant", project_path: "/src/project",
      pr_status: { pr_id: "p61", repository: "acme/app", number: 261, state: "ci_pending" },
    } },
    workflowRuns: { ...s.workflowRuns, r61: { _id: "r61", spawner_conversation_id: id, takes_change: true, status: "running", created_at: NOW - HOUR, updated_at: NOW - 60_000, current_node_id: "ci", current_node_label: "CI" } },
  }));
  const r = row(61, "Shipping", 1, [sess("ship61", "Shipping session", "dormant", 0), sess("idle61", "Idle session", "dormant", 2)]);
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-61");
    const ship = line(b, "jx7ship");
    expect(ship.querySelector('[data-status-mark="shipping"]')).not.toBeNull();
    const status = ship.querySelector("[data-item-shipping] [data-activity-line=\"shipping\"]")!;
    expect(status.textContent).toContain("CI running · #261");
    expect(status.querySelector("[data-ship-bar]")!.getAttribute("data-ship-bar")).toBe("ci");
    // Its age stays after it.
    expect(meta(b, "jx7ship")).toMatch(/ago$|^just now$/);
    expect(line(b, "jx7idle").querySelector("[data-item-shipping]")).toBeNull();
  } finally {
    await page.unmount();
    useInboxStore.setState((s: any) => {
      const { [id]: _, ...rest } = s.sessions;
      const { r61: __, ...runs } = s.workflowRuns ?? {};
      return { sessions: rest, workflowRuns: runs };
    });
  }
}, 60_000);

test("the list draws a row's first LIST_ITEMS open items, then \"N more\" to the priority's page", async () => {
  expect(LIST_ITEMS).toBe(5);
  // Critical tasks: the open list holds them (a medium one folds as low priority instead).
  const many = row(52, "Many", 1, Array.from({ length: 8 }, (_, i) => task(`ct-52${i}`, `Task ${i}`, "open", "high", { last_active_at: NOW - i * HOUR })));
  const five = row(53, "Five", 2, Array.from({ length: 5 }, (_, i) => task(`ct-53${i}`, `Task ${i}`, "open", "high", { last_active_at: NOW - i * HOUR })));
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
    // Within a state, newest first by the age each line shows: the plan's activity (3h) before ct-201's making (4d).
    const ship = block(page.container, "pri-2");
    expect(itemIds(ship)).toEqual(["jx7driv", "jx7revi", "pl-1075", "ct-201", "ct-202"]);
    expect(ship.querySelector("[data-items-more]")!.textContent).toBe("1 more");
    expect(doneToggle(ship)!.textContent).toBe("1 done");
    // "N more" leads the one fold line, the counts after it: "1 more, 1 done".
    const fold = ship.querySelector("[data-items-fold]")!;
    expect(fold.contains(ship.querySelector("[data-items-more]"))).toBe(true);
    expect(fold.textContent).toBe("1 more,1 done");
    // The chevron leads only a line a count leads: after "N more" it would read as a separator.
    expect(fold.querySelector("svg")).toBeNull();
    expect(block(page.container, "pri-52").querySelector("[data-items-fold]")!.textContent).toBe("3 more");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a task a session stands for is that session's line, which says only its age; the task has no line of its own", async () => {
  const r = row(54, "Stand-ins", 1, [
    sess("stand1", "Building the grader", "working", 0, { task: "ct-6001", task_status: "in_progress", task_priority: "high" }),
    task("ct-6002", "Another task", "open", "high"),
  ]);
  const page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-54");
    expect(itemIds(b)).toEqual(["jx7stan", "ct-6002"]);
    expect(b.querySelector('li[data-item="ct-6001"]')).toBeNull();
    // The session's line no longer names the task it stands for: its meta is its age alone.
    expect(b.querySelector("[data-stands-for]")).toBeNull();
    expect(meta(b, "jx7stan")).toBe("just now");
    // The line still opens the session.
    expect(href(b, "jx7stan")).toBe(`/conversation/${fixtureId("stand1")}`);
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
    // The mark says it errored; the line says only its age.
    expect(item.querySelector("[data-item-meta]")!.textContent).toBe("1h ago");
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

test("under a coarse pointer every control on the list is a 44px target, at every layout; each item line is one whole target whose title is whole, wrapping rather than cut", async () => {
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
      // Open a done fold and a low-priority fold, so their lines are in the count too.
      await press(doneToggle(block(page.container, "pri-2"))!);
      await press(lowToggle(block(page.container, "pri-3"))!);
      const controls = [...page.container.querySelectorAll("a[href], button, [role=button]")];
      expect(controls.length).toBeGreaterThan(30);
      const small = controls.filter((el) => !sized.test(el.className) && !inTallRow(el) && !mouseOnly(el)).map((el) => el.outerHTML.slice(0, 120));
      expect(small.join("\n")).toBe("");
      // Each line's link fills its row; its title is never cut (no truncate, no clamp): a long one wraps, its age on the first line.
      const lines = [...page.container.querySelectorAll("li[data-item]")];
      expect(lines.length).toBeGreaterThan(10);
      for (const li of lines) {
        expect(li.className.split(" ")).toContain("[@media(pointer:coarse)]:min-h-11");
        expect(li.querySelector("[data-item-link]")!.className.split(" ")).toContain("self-stretch");
        const title = li.querySelector("[data-item-title]")!.className;
        expect(title.split(" ")).not.toContain("truncate");
        expect(title).not.toContain("line-clamp");
        expect(title.split(" ")).toContain("break-words");
        expect(li.className.split(" ")).toContain("items-start");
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
