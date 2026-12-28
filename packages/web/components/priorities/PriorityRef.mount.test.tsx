// A priority as an object, mounted in jsdom over a convex transport that
// answers by name (test-helpers/missingBackend.tsx) with priorities.show's
// contract. Proves: `pri-N` in a message is a pill (owner's face, rank badge,
// title, critical meter, n/m; a wide one wraps as prose) that opens
// /priorities/pri-N; hovering it shows the card (face, rank badge, title, its
// first open items with their states, pri-N, Share and Open), a teammate's
// with their face and real rank; on a touch screen a tap opens the same card
// as a bottom sheet; alone on a line it is the card; and the page at
// /priorities/pri-N is the list row made bigger: a top line with "←
// Priorities", New session and ⋯ (whose Share… opens the share popover with
// Copy ID), its title (the owner double-clicks it to rename), the ten days,
// every item with nothing folded: its open ones best first, its low-priority
// tasks quiet after them, then its done ones (closed sessions among them,
// shipped ones drawing the done mark) as a Completed timeline, dated by day; the session a
// link names highlighted, and the corrections; no meta line or AI summary.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityRef.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { describeFailures, fixtureId, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/conversation/x");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { EntityIdPill } = await import("../EntityIdPill");
const { EntityObjectCard } = await import("../EntityObjectCard");
const { default: PriorityPage } = await import("./PriorityPage");
const { PriorityRankChip } = await import("../inbox/PriorityRankChip");
const { lastDays } = await import("../../lib/priorityList");
const { plan, sess, task } = await import("../../test-helpers/prioritiesList");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const days = lastDays(10, NOW);

const PLAN = plan("pl-1075", "Codecast follows what each person drives", 5, 6);
const BUILD = sess("build", "Priorities feature build", "needs_you", 3);
const ITEMS = [
  BUILD,
  sess("runone", "Review · ct-9001 mapping", "idle", 5, { workflow: true }),
  task("ct-61", "Calibrate goal finding and session mapping", "open", "high"),
  task("ct-62", "Session mapping reaches 0.75", "open", "urgent"),
  PLAN,
  task("ct-63", "Priorities page redesign", "open", "low"),
  task("ct-64", "Priorities live behind a flag", "done", "high", { last_active_at: NOW - 2 * HOUR }),
  task("ct-65", "Turn on for the Union team", "done", "urgent", { last_active_at: NOW - DAY }),
];

const DETAIL = {
  _id: fixtureId("pri60"), short_id: "pri-60", title: "Priorities for Union",
  summary: "Priorities is live on Union; session mapping sits around 0.65, short of the 0.75 bar, and calibration is paused.",
  status: "active", rank: 7, person_pos: null, ai_rank: 7, rank_source: "ai", status_set_by: "pass", serves: null,
  steps: [],
  items: ITEMS,
  counts: { critical_done: 2, critical_total: 4 },
  workspace: `team:${TEAM_ID}`, user_id: VIEWER_ID, owner: "Dana Viewer", owner_image: null, mine: true,
  first_seen_at: NOW - 3 * DAY, last_active_at: NOW, done_at: null, session_count: 2, session_count_more: false, sessions: [], correction_pending: true,
  other_sessions: [],
  shipped_sessions: [] as string[],
  corrections: [{ _id: "c1", text: "Calibration scorer belongs here, not under Calibrate goal finding.", status: "pending", created_at: NOW - DAY }],
};
/** DETAIL with other items. */
const withItems = (items: unknown[], over: Record<string, unknown> = {}) => ({ ...DETAIL, items, ...over });
const at = (n: number) => days.map((_, i) => (i === days.length - 1 ? n : i === days.length - 2 ? 6 : 0));
const HISTORY = { days, lanes: [{ key: "pri-60", short_id: "pri-60", title: "Priorities for Union", status: "active", counts: at(1), total: 7 }] };

answers["priorities:show"] = DETAIL;
answers["priorities:history"] = HISTORY;

// The sessions DETAIL says ask, as the sidebar files them under Needs You (blocked on the viewer, theirs): only
// such a row makes an item read Needs you.
const asking = { message_count: 4, status: "completed", updated_at: NOW - 10 * 60_000, last_turn_at: NOW - 11 * 60_000, user_id: VIEWER_ID, thread_state_status: "blocked", thread_state_at: NOW - 10 * 60_000 };
useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, ...Object.fromEntries([fixtureId("build"), fixtureId("evalmap"), fixtureId("polish")].map((id) => [id, { _id: id, title: id, ...asking }])) } }));

const inRouter = (node: React.ReactNode, path = "/conversation/x") => mountSurface(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
const coarse = (on: boolean) => {
  const mm = (q: string) => ({ matches: on && q === "(pointer: coarse)", media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false });
  (window as any).matchMedia = mm;
  (globalThis as any).matchMedia = mm;
};

afterEach(() => {
  coarse(false);
  useInboxStore.setState({ priorityDetails: {} } as any);
});

test("pri-N in a message is a pill: face, rank badge, title, critical meter, and it opens the priority's page", async () => {
  const page = await inRouter(<p>Can you pick up <EntityIdPill shortId="pri-60" /> next?</p>);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-pill]"));
    expect(describeFailures(page)).toBe("");
    const pill = page.container.querySelector("[data-priority-pill]") as HTMLAnchorElement;
    expect(pill.getAttribute("href")).toBe("/priorities/pri-60");
    expect(pill.textContent).toContain("Priorities for Union");
    expect(pill.querySelector("[data-critical-meter]")?.textContent).toBe("2/4");
    // The owner's face (your own initial, with no picture), then the rank badge, then the title; each an image with its name.
    const face = pill.querySelector("[data-owner-face]")!;
    expect(face.getAttribute("role")).toBe("img");
    expect(face.getAttribute("aria-label")).toBe("You");
    expect(face.getAttribute("title")).toBe("You");
    expect(face.textContent).toBe("D");
    const badge = pill.querySelector("[data-rank-mark]")!;
    expect(badge.textContent).toBe("7");
    expect(badge.getAttribute("role")).toBe("img");
    expect(badge.getAttribute("aria-label")).toBe("Rank 7");
    expect([...pill.children].map((c) => (c.hasAttribute("data-owner-face") ? "face" : c.hasAttribute("data-rank-mark") ? "rank" : c.hasAttribute("data-critical-meter") ? "meter" : "title"))).toEqual(["face", "rank", "title", "meter"]);
    // Not in a wide row: the title truncates.
    expect(pill.className).toContain("inline-flex");
    // The row went through the store, as every surface reads it.
    expect(Object.values((useInboxStore.getState() as any).priorityDetails).map((r: any) => r.short_id)).toEqual(["pri-60"]);
  } finally {
    await page.unmount();
  }
});

test("a priority's own page never links to itself: a cut row whose items have not arrived draws nothing there, while the list links to the page", async () => {
  const { ItemList } = await import("./Items");
  const { buildModels } = await import("../../lib/priorityList");
  const { row } = await import("../../test-helpers/prioritiesList");
  const model = buildModels([row(70, "Still loading", 1, [], { items_cut: true })], undefined, () => undefined, lastDays(10, Date.now()))[0];
  const onPage = await inRouter(<div data-host><ItemList model={model} page /></div>, "/priorities/pri-70");
  try {
    expect(onPage.container.querySelector("[data-host]")!.innerHTML).toBe("");
  } finally {
    await onPage.unmount();
  }
  const onList = await inRouter(<ItemList model={model} />, "/priorities");
  try {
    expect(onList.container.querySelector("[data-items-more]")!.getAttribute("href")).toBe("/priorities/pri-70");
  } finally {
    await onList.unmount();
  }
});

test("a priority line's Shipping status never draws a link of its own, even when the step waits on you: the line itself is the link", async () => {
  const { ShippingStatus } = await import("../inbox/ActivityLine");
  const page = await inRouter(<a href="/conversation/x"><ShippingStatus activity={{ state: "shipping", stage: "review", failed: false, words: "Approve to land", holder: "you" }} /></a>);
  try {
    const status = page.container.querySelector('[data-activity-line="shipping"]')!;
    expect(status.textContent).toContain("Approve to land");
    // The rail's own row: its ↳, and the words in the attention colour.
    expect(status.querySelector("[data-al-arrow]")).not.toBeNull();
    expect(status.querySelector('[title="Approve to land"]')!.className).toContain("text-sol-yellow/90");
    expect(status.querySelector("a, [data-ship-action]")).toBeNull();
  } finally {
    await page.unmount();
  }
});

test("the critical meter draws a pip per critical task up to MAX_PIPS (8); past it each pip is a share of the path, filled as far as the done share reaches", async () => {
  const { CriticalMeter } = await import("./PriorityRef");
  const cases: Array<[number, number]> = [[2, 4], [8, 8], [10, 20], [20, 20], [1, 20], [19, 20], [0, 9]];
  const page = await inRouter(<p>{cases.map(([done, total]) => <CriticalMeter key={`${done}/${total}`} done={done} total={total} />)}<CriticalMeter done={0} total={0} /></p>);
  try {
    const meters = [...page.container.querySelectorAll("[data-critical-meter]")];
    // No critical path: no meter at all.
    expect(meters).toHaveLength(cases.length);
    const read = (m: Element) => {
      const pips = [...m.querySelectorAll("i")];
      return { pips: pips.length, filled: pips.filter((i) => i.className.includes("bg-sol-green")).length, text: m.textContent, label: m.getAttribute("aria-label") };
    };
    expect(meters.map(read)).toEqual([
      { pips: 4, filled: 2, text: "2/4", label: "2 of 4 critical tasks done" },
      { pips: 8, filled: 8, text: "8/8", label: "8 of 8 critical tasks done" },
      { pips: 8, filled: 4, text: "10/20", label: "10 of 20 critical tasks done" },
      { pips: 8, filled: 8, text: "20/20", label: "20 of 20 critical tasks done" },
      // A pip fills only when its whole share is done: one of twenty fills none, nineteen fill seven.
      { pips: 8, filled: 0, text: "1/20", label: "1 of 20 critical tasks done" },
      { pips: 8, filled: 7, text: "19/20", label: "19 of 20 critical tasks done" },
      { pips: 8, filled: 0, text: "0/9", label: "0 of 9 critical tasks done" },
    ]);
  } finally {
    await page.unmount();
  }
});

test("hovering the pill shows the card: face, rank badge, title, its first open items with their states, pri-N, Share and Open; no summary, no meter", async () => {
  const page = await inRouter(<p>See <EntityIdPill shortId="pri-60" /></p>);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-pill]"));
    const trigger = page.container.querySelector("[data-priority-pill]")!.parentElement!;
    await act(async () => {
      trigger.dispatchEvent(new (window as any).MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new (window as any).MouseEvent("mouseenter", { bubbles: false }));
      // A hover opens once the pointer moves (useHoverCard holds a still pointer's enter).
      trigger.dispatchEvent(new (window as any).MouseEvent("mousemove", { bubbles: true, movementX: 3 }));
    });
    await page.waitFor(() => !!document.querySelector("[data-priority-card]"), 2000);
    const card = document.querySelector("[data-priority-card]") as HTMLElement;
    expect(card).not.toBeNull();
    const text = card.textContent!;
    expect(text).toContain("Priorities for Union");
    expect(text).toContain("pri-60");
    expect(card.querySelector("[data-owner-face]")?.getAttribute("title")).toBe("You");
    expect(card.querySelector("[data-rank-mark]")?.textContent).toBe("7");
    // Its first three open items, best first, each with its state; the rest of the open ones counted (its low-priority task is
    // not open work here, so not among them). Needs you opens the session to answer.
    const listed = [...card.querySelectorAll("[data-priority-items] li[data-item]")].map((li) => `${li.getAttribute("data-item")}:${li.getAttribute("data-state")}`);
    expect(listed).toEqual([`${BUILD.short_id}:needs_you`, "pl-1075:idle", `${sess("runone", "", "idle", 0).short_id}:idle`]);
    expect(card.querySelector("[data-priority-items]")!.textContent).toContain("+2 more");
    expect(card.querySelector(`li[data-item="${BUILD.short_id}"] a`)?.getAttribute("href")).toBe(`/conversation/${fixtureId("build")}`);
    expect(card.querySelector('li[data-item="pl-1075"] a')?.getAttribute("href")).toBe("/plans/pl-1075");
    // The items and their marks say where it stands: no AI summary, no critical pips.
    expect(text).not.toContain("session mapping sits around 0.65");
    expect(card.querySelector("[data-critical-meter]")).toBeNull();
    expect(card.querySelector("[data-priority-share]")).not.toBeNull();
    expect(card.querySelector("[data-priority-open]")?.getAttribute("href")).toBe("/priorities/pri-60");
  } finally {
    await page.unmount();
  }
});

test("a teammate's card: their face and real rank, its items, and no write control", async () => {
  answers["priorities:show"] = { ...DETAIL, mine: false, user_id: fixtureId("mate"), owner: "Sam Teammate", owner_image: null, rank: 3, person_pos: 3, rank_source: "person" };
  const page = await inRouter(<EntityObjectCard refId="pri-60" count={1} />);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-card]"));
    const card = page.container.querySelector("[data-priority-card]")!;
    expect(card.querySelector("[data-owner-face]")?.getAttribute("aria-label")).toBe("Sam Teammate");
    expect(card.querySelector("[data-owner-face]")?.textContent).toBe("S");
    expect(card.querySelector("[data-rank-mark]")?.textContent).toBe("3");
    expect(card.querySelectorAll("[data-priority-items] li[data-item]").length).toBeGreaterThan(0);
    expect(card.querySelector("[data-priority-menu]")).toBeNull();
  } finally {
    await page.unmount();
    answers["priorities:show"] = DETAIL;
  }
});

test("a priority with no rank shows the target in the badge's place; a wide pill wraps as prose, never between its face, badge and first word", async () => {
  answers["priorities:show"] = { ...DETAIL, status: "set_aside", rank: null, ai_rank: null };
  const page = await inRouter(<p><EntityIdPill shortId="pri-60" wide /></p>);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-pill]"));
    const pill = page.container.querySelector("[data-priority-pill]") as HTMLElement;
    expect(pill.querySelector('[data-rank-mark="none"]')?.tagName.toLowerCase()).toBe("svg");
    expect(pill.className).not.toContain("inline-flex");
    expect(pill.className).toContain("[box-decoration-break:clone]");
    expect(pill.querySelector(".truncate")).toBeNull();
    // "Priorities for Union": face, badge and "Priorities" hold together, as do "Union" and the meter; "for" may wrap.
    const lead = pill.querySelector("[data-pill-lead]")!;
    expect(lead.className).toContain("whitespace-nowrap");
    expect(lead.querySelector("[data-owner-face]")).not.toBeNull();
    expect(lead.querySelector("[data-rank-mark]")).not.toBeNull();
    expect(lead.textContent).toBe("DPriorities");
    const tail = pill.querySelector("[data-pill-tail]")!;
    expect(tail.className).toContain("whitespace-nowrap");
    expect(tail.textContent).toBe("Union2/4");
    expect(pill.textContent).toBe("DPriorities for Union2/4");
  } finally {
    await page.unmount();
    answers["priorities:show"] = DETAIL;
  }
});

test("on a touch screen a tap opens the same card as a bottom sheet, and does not leave the message", async () => {
  coarse(true);
  const page = await inRouter(<p>See <EntityIdPill shortId="pri-60" /></p>);
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-pill]"));
    const pill = page.container.querySelector("[data-priority-pill]") as HTMLElement;
    let defaultPrevented = false;
    await act(async () => {
      const e = new (window as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      pill.dispatchEvent(e);
      defaultPrevented = e.defaultPrevented;
    });
    expect(defaultPrevented).toBe(true);
    await page.waitFor(() => !!document.querySelector("[data-priority-sheet]"), 2000);
    const sheet = document.querySelector("[data-priority-sheet]") as HTMLElement;
    expect(sheet).not.toBeNull();
    expect(sheet.querySelector("[data-priority-card]")?.textContent).toContain("Priorities feature build");
    expect(sheet.querySelector(`li[data-item="${BUILD.short_id}"][data-state="needs_you"]`)).not.toBeNull();
    expect(sheet.querySelector("[data-priority-open]")?.getAttribute("href")).toBe("/priorities/pri-60");
  } finally {
    await page.unmount();
  }
});

test("a card's priority chip, tapped, opens the sheet whose Open lands on that card's session; Share still sends the priority's own page", async () => {
  coarse(true);
  const page = await inRouter(<PriorityRankChip rank={{ rank: 1, workspace: null, shortId: "pri-60", title: "Priorities for Union" }} sessionId={fixtureId("chipped")} />);
  try {
    const chip = page.container.querySelector("[data-priority-chip]") as HTMLElement;
    expect(chip.getAttribute("href")).toBe(`/priorities/pri-60?session=${fixtureId("chipped")}`);
    await act(async () => {
      chip.dispatchEvent(new (window as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await page.waitFor(() => !!document.querySelector("[data-priority-sheet] [data-priority-open]"), 2000);
    expect(document.querySelector("[data-priority-sheet] [data-priority-open]")?.getAttribute("href")).toBe(`/priorities/pri-60?session=${fixtureId("chipped")}`);
  } finally {
    await page.unmount();
    coarse(false);
  }
});

test("pri-N alone on its line is the card its pill opens", async () => {
  const page = await inRouter(<EntityObjectCard refId="pri-60" count={1} />);
  try {
    await page.waitFor(() => !!page.container.querySelector('[data-entity-card="priority"]'));
    expect(describeFailures(page)).toBe("");
    const card = page.container.querySelector('[data-entity-card="priority"] [data-priority-card]')!;
    expect(card.textContent).toContain("Priorities for Union");
    expect(card.querySelector(`li[data-item="${BUILD.short_id}"][data-state="needs_you"]`)).not.toBeNull();
  } finally {
    await page.unmount();
  }
});

test("the page folds nothing: its open items best first, then its low-priority tasks quiet, then its done ones as a Completed timeline", async () => {
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-items]"));
    const el = page.container;
    const ids = (sel: string) => [...el.querySelectorAll(`${sel} li[data-item]`)].map((li) => li.getAttribute("data-item"));
    const open = [...el.querySelectorAll("[data-items-open] li[data-item]")].map((li) => `${li.getAttribute("data-item")}:${li.getAttribute("data-state")}`);
    expect(open).toEqual([`${BUILD.short_id}:needs_you`, "pl-1075:idle", `${sess("runone", "", "idle", 0).short_id}:idle`, "ct-61:unstarted", "ct-62:unstarted"]);
    // The three groups, in this order, each drawn whole: no "N more", no fold line, nothing to press.
    const groups = [...el.querySelector("[data-items]")!.children].map((c) => (c.hasAttribute("data-items-open") ? "open" : c.hasAttribute("data-items-low") ? "low" : c.hasAttribute("data-items-timeline") ? "done" : c.tagName));
    expect(groups).toEqual(["open", "low", "done"]);
    expect(el.querySelector("[data-items-more], [data-items-fold], [data-items-done], [data-items-low-fold]")).toBeNull();
    // The low-priority task is a quiet line; open ones are not. No line says "Critical".
    expect(ids("[data-items-low]")).toEqual(["ct-63"]);
    expect(el.querySelector('li[data-item="ct-63"]')!.hasAttribute("data-quiet")).toBe(true);
    expect(el.querySelector('li[data-item="ct-63"] [data-item-title]')!.className).toContain("text-sol-text-dim");
    expect(el.querySelector('li[data-item="ct-62"]')!.hasAttribute("data-quiet")).toBe(false);
    expect(el.querySelector("[data-items] [data-critical]")).toBeNull();
    // The done ones draw as the Completed timeline, newest first, each on a node of the spine.
    const timeline = el.querySelector("[data-items-done-list][data-items-timeline]")!;
    expect(timeline.querySelector("[data-timeline-header]")!.textContent).toContain("History");
    expect(timeline.querySelector("[data-timeline-spine]")).not.toBeNull();
    expect(ids("[data-items-timeline]")).toEqual(["ct-64", "ct-65"]);
    expect([...timeline.querySelectorAll("[data-timeline-node]")].map((n) => n.getAttribute("data-timeline-node"))).toEqual(["done", "done"]);
    expect(timeline.querySelectorAll("[data-timeline-node][data-newest]")).toHaveLength(1);
    expect(timeline.querySelectorAll("[data-timeline-day-label]").length).toBeGreaterThan(0);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the page draws closed sessions with the done items in its timeline, most recent first; a closed one whose work reached main draws the done mark", async () => {
  const closed = [
    sess("plain", "Abandoned spike", "killed", 1),
    sess("settled", "Mapping notes", "done", 2),
    sess("shipped", "Visual design polish", "killed", 30),
  ];
  // Which closed ones landed is show's alone to say.
  answers["priorities:show"] = withItems([BUILD, ...closed], { shipped_sessions: [fixtureId("shipped")] });
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-items-timeline]"));
    const el = page.container;
    const line = (tag: string) => el.querySelector(`[data-items-timeline] li[data-item="${sess(tag, "", "done", 0).short_id}"]`)!;
    expect([...el.querySelectorAll("[data-items-timeline] li[data-item]")].map((li) => li.getAttribute("data-item"))).toEqual(closed.map((c) => c.short_id));
    // One mark a row, as on the Completed timeline: the line draws none of its own, and under its day heading no age either.
    for (const tag of ["plain", "settled", "shipped"]) {
      expect(line(tag).querySelector("[data-status-mark]")).toBeNull();
      expect(line(tag).querySelector("[data-item-meta]")!.textContent).toBe("");
    }
    // The spine's node says how each ended, never a word: a ✕ for one closed before its work shipped, a check for the others.
    const node = (tag: string) => line(tag).closest("ol > li")!.querySelector("[data-timeline-node]")!.getAttribute("data-timeline-node");
    expect(["plain", "settled", "shipped"].map(node)).toEqual(["closed", "done", "done"]);
  } finally {
    answers["priorities:show"] = DETAIL;
    await page.unmount();
  }
}, 60_000);

test("the page opened at a session (a card's priority chip) highlights that session's line alone and brings it into view", async () => {
  const proto = (window as any).HTMLElement.prototype;
  const real = proto.scrollIntoView;
  const seen: string[] = [];
  proto.scrollIntoView = function (this: Element) { seen.push(this.getAttribute("data-item") ?? ""); };
  const chipped = sess("chipped", "Priority page cleanup", "working", 3);
  answers["priorities:show"] = withItems([...ITEMS, chipped, sess("other", "Mapping notes", "working", 2)]);
  const lit = (page: { container: Element }) => [...page.container.querySelectorAll("[data-item][data-focus]")].map((r) => r.getAttribute("data-item"));
  try {
    const at = await inRouter(<PriorityPage id="pri-60" />, `/priorities/pri-60?session=${fixtureId("chipped")}`);
    try {
      await at.waitFor(() => !!at.container.querySelector("[data-items]"));
      expect(lit(at)).toEqual([chipped.short_id]);
      expect(seen).toEqual([chipped.short_id]);
    } finally {
      await at.unmount();
    }
    // A session no longer on the page highlights nothing and scrolls nowhere.
    seen.length = 0;
    const gone = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60?session=nowhere");
    try {
      await gone.waitFor(() => !!gone.container.querySelector("[data-items]"));
      expect(lit(gone)).toEqual([]);
      expect(seen).toEqual([]);
    } finally {
      await gone.unmount();
    }
  } finally {
    answers["priorities:show"] = DETAIL;
    if (real) proto.scrollIntoView = real;
    else delete proto.scrollIntoView;
  }
}, 60_000);

test("the page: a top line of ← Priorities, New session and ⋯; its title below; ten days; its items, its plan among them; corrections; no meta line or AI summary", async () => {
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-page]"));
    expect(describeFailures(page)).toBe("");
    const el = page.container;
    expect(el.querySelector("h1")?.textContent).toBe("Priorities for Union");
    // Its glyph is the registered priority mark, its title beside it.
    expect(el.querySelector('header [data-mark="entity.priority"]')!.hasAttribute("data-mark-labeled")).toBe(true);
    // The priority's own page shows its title whole.
    expect(el.querySelector("h1")!.className).not.toContain("line-clamp");
    // No meta line (rank, id, started, pips), no AI summary, no Next box, no Linked section.
    expect(el.querySelector("[data-priority-meta], [data-rank], [data-rank-by], [data-ai-summary], [data-priority-next], [data-linked], [data-action]")).toBeNull();
    expect(el.textContent).not.toContain(DETAIL.summary);
    expect(el.textContent).not.toContain("Started");
    // The viewer's own priority names no owner.
    expect(el.querySelector("[data-priority-owner]")).toBeNull();

    // One top line: "← Priorities" on the left, New session and ⋯ on the right; the title has the line below to itself.
    const topline = el.querySelector("header [data-priority-topline]")!;
    const back = topline.querySelector("[data-priority-back]")!;
    expect(back.getAttribute("href")).toBe("/priorities");
    expect(back.textContent!.trim()).toBe("Priorities");
    const actions = topline.querySelector("[data-priority-actions]")!;
    expect([...topline.children].map((c) => (c.hasAttribute("data-priority-back") ? "back" : c.hasAttribute("data-priority-actions") ? "actions" : c.tagName))).toEqual(["back", "actions"]);
    expect(actions.className.split(" ")).toContain("ml-auto");
    expect(topline.contains(el.querySelector("h1"))).toBe(false);
    // Only one way back on the page.
    expect(el.querySelectorAll('a[href="/priorities"]')).toHaveLength(1);
    // On a phone New session is its glyph, its name kept for a screen reader rather than removed.
    const newSession = actions.querySelector("[data-new-session-priority]")!;
    expect(newSession.textContent).toContain("New session");
    expect(newSession.querySelector("span")!.className).toContain("[@container(max-width:40rem)]:sr-only");
    expect(newSession.innerHTML).not.toContain("[@container(max-width:40rem)]:hidden");
    expect(el.querySelector("[data-correct-priority]")).toBeNull();
    // New session, then ⋯. Share is no icon of its own: ⋯ holds it, and the popover hangs from a hidden anchor under ⋯.
    const menu = actions.querySelector('[data-priority-menu="pri-60"]')!;
    expect(menu).not.toBeNull();
    expect(newSession.compareDocumentPosition(menu) & (window as any).Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(el.querySelector("[data-share-trigger]")).toBeNull();
    expect(actions.querySelector("[data-share-anchor]")).not.toBeNull();
    // The old phone header, its actions on a row of their own above the title, is gone.
    expect(el.querySelector("header")!.innerHTML).not.toContain("order-first");
    expect(el.querySelector("header")!.innerHTML).not.toContain("[@container(max-width:40rem)]:flex-col");

    // Ten days across the page, today last, each with its date.
    const ten = el.querySelector("[data-ten-days]")!;
    expect([...ten.querySelectorAll("[data-day]")].map((d) => d.getAttribute("data-count"))).toEqual(["0", "0", "0", "0", "0", "0", "0", "0", "6", "1"]);
    expect(ten.textContent).toContain("Today");

    // Its plan is one of its items, a line like the rest, never a block of its own.
    const plan = el.querySelector('[data-items] li[data-item="pl-1075"]')!;
    expect(plan.getAttribute("data-kind")).toBe("plan");
    expect(plan.querySelector("[data-item-link]")!.getAttribute("href")).toBe("/plans/pl-1075");
    expect(plan.querySelector("[data-item-meta]")!.textContent).toBe("5/6");
    expect(el.querySelectorAll('[data-item="pl-1075"]')).toHaveLength(1);

    // Corrections, each its text.
    const corrections = el.querySelector("[data-corrections]")!;
    expect(corrections.querySelector("[data-correction-text]")!.textContent).toBe("Calibration scorer belongs here, not under Calibrate goal finding.");
  } finally {
    await page.unmount();
  }
});

test("a priority its session runs: Go to orchestrator session under the goal opens that session; none when no session runs it", async () => {
  const SESSION = fixtureId("orchestr");
  answers["priorities:show"] = withItems(ITEMS, { session_run: true, session_id: SESSION, done_when: "Your queue holds no settled card", status: "evaluating", rank: null, check_at: NOW + 2 * DAY });
  let page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-orchestrator-session]"));
    const go = page.container.querySelector("[data-orchestrator-session]")!;
    expect(go.textContent).toBe("Go to orchestrator session");
    expect(go.getAttribute("href")).toBe(`/conversation/${SESSION}`);
    expect(go.querySelector("[data-session-status], svg, span")).not.toBeNull();
    // Right under the goal, before the ten days.
    const goal = page.container.querySelector("[data-priority-goal]")!;
    expect(goal.nextElementSibling).toBe(go);
  } finally {
    await page.unmount();
    answers["priorities:show"] = DETAIL;
    useInboxStore.setState({ priorityDetails: {} } as any);
  }
  page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-page]"));
    expect(page.container.querySelector("[data-orchestrator-session]")).toBeNull();
  } finally {
    await page.unmount();
  }
});

test("the page's strip, with no typing yet, is its baseline: no counts, no hover cards", async () => {
  delete answers["priorities:history"];
  // Nothing held from the pages the tests above drew.
  const { forgetWaitingAnswers } = await import("../../lib/queryAnswers");
  forgetWaitingAnswers();
  useInboxStore.setState({ queryAnswers: {} } as any);
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-ten-days] [data-day-strip]"));
    const strip = page.container.querySelector("[data-ten-days] [data-day-strip]")!;
    expect(strip.hasAttribute("data-pending")).toBe(true);
    expect(strip.querySelectorAll("[data-count]")).toHaveLength(0);
    // The dates still sit under the columns.
    expect(strip.textContent).toContain("Today");
  } finally {
    await page.unmount();
    answers["priorities:history"] = HISTORY;
  }
});

test("the page's ⋯ holds Share…, which opens the share popover holding the priority's id with Copy ID", async () => {
  const copied: string[] = [];
  const nav = window.navigator as any;
  const realClipboard = nav.clipboard;
  Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (t: string) => { copied.push(t); } } });
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector('[data-priority-menu="pri-60"]'));
    expect(document.querySelector("[data-copy-id]")).toBeNull();
    await act(async () => { page.container.querySelector('[data-priority-menu="pri-60"]')!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const share = document.querySelector('[role="menuitem"][data-act="share"]') as HTMLElement;
    expect(share.textContent).toBe("Share…");
    await act(async () => { share.click(); await new Promise((r) => setTimeout(r, 20)); });
    await page.waitFor(() => !!document.querySelector("[data-copy-id]"), 2000);
    const row = document.querySelector("[data-copy-id]")!;
    expect(row.textContent).toContain("pri-60");
    await act(async () => { (row.querySelector('[data-act="copy-id"]') as HTMLElement).click(); await new Promise((r) => setTimeout(r, 20)); });
    expect(copied).toEqual(["pri-60"]);
  } finally {
    await page.unmount();
    Object.defineProperty(nav, "clipboard", { configurable: true, value: realClipboard });
  }
});

test("the owner double-clicks the page's title to rename it in place: Enter saves, Escape takes it back; Rename is in ⋯ for touch only", async () => {
  useInboxStore.getState().syncTable("priorities", [{ ...listRows()[0], title: DETAIL.title }] as any);
  const sent: Array<[string, unknown[]]> = [];
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: unknown[]) => { sent.push([action, args]); return null; });
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  const el = page.container;
  const input = () => el.querySelector('[data-rename-input][aria-label="Priority title"]') as HTMLInputElement | null;
  const dbl = () => act(async () => { el.querySelector("h1")!.dispatchEvent(new (window as any).MouseEvent("dblclick", { bubbles: true })); });
  const keyIn = (k: string, value: string) => act(async () => {
    input()!.value = value;
    input()!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: k, bubbles: true }));
  });
  try {
    await page.waitFor(() => !!el.querySelector("[data-priority-page]"));
    await dbl();
    expect(input()!.value).toBe(DETAIL.title);
    await keyIn("Escape", "Not this");
    expect(input()).toBeNull();
    expect(el.querySelector("h1")!.textContent).toBe(DETAIL.title);
    // Focus goes back to the title, never to the page.
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(document.activeElement).toBe(el.querySelector("h1"));
    // A bare blur (an extension that ate Escape) takes the edit back too.
    await dbl();
    await act(async () => { input()!.value = "Abandoned"; input()!.blur(); });
    expect(input()).toBeNull();
    expect(el.querySelector("h1")!.textContent).toBe(DETAIL.title);
    await dbl();
    await keyIn("Enter", "Priorities for Union, calibrated");
    expect(input()).toBeNull();
    expect(el.querySelector("h1")!.textContent).toBe("Priorities for Union, calibrated");
    for (let i = 0; i < 20 && !sent.some(([a]) => a === "renamePriorityTitle"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(sent.filter(([a]) => a === "renamePriorityTitle").map(([, args]) => args)).toEqual([["pri-60", "Priorities for Union, calibrated"]]);
    // On a touch screen, which has no double-click to speak of, the ⋯ keeps Rename.
    await act(async () => { el.querySelector('[data-priority-menu="pri-60"]')!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const rename = document.querySelector('[role="menuitem"][data-act="rename"]') as HTMLElement;
    expect(rename.className).toContain("[@media(pointer:fine)]:hidden");
    await act(async () => { rename.click(); await new Promise((r) => setTimeout(r, 20)); });
    expect(input()).not.toBeNull();
  } finally {
    await page.unmount();
    (useInboxStore.getState() as any)._clearRuntimeBindings?.();
    // The stub dispatch never settles the rename's lock (lib/dispatchBinding does).
    useInboxStore.setState({ pending: {} } as any);
    useInboxStore.getState().syncTable("priorities", [] as any);
  }
});

const { isDetailPinned } = await import("../../lib/detailRows");
const { renderGalleryRecords, GALLERY_PRIORITY } = await import("../../lib/renderGallery");

/** The list row of DETAIL as priorities.list carries it, beside another of the owner's that sits first. */
const listRows = () => {
  const { corrections: _c, other_sessions: _o, shipped_sessions: _s, ...row } = DETAIL;
  return [
    { ...row, title: "Priorities for Union, as listed", person_pos: null, ai_rank: 7 },
    { ...row, _id: fixtureId("pri61"), short_id: "pri-61", title: "Another one", person_pos: 2, ai_rank: null, rank_source: "person", items: [] },
  ];
};

test("the list row wins: the detail holds only what show alone returns, and the store's own writes paint on the page at once", async () => {
  useInboxStore.getState().syncTable("priorities", listRows() as any);
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-page]"));
    const el = page.container;
    // Every field the list row carries is read from it.
    expect(el.querySelector("h1")?.textContent).toBe("Priorities for Union, as listed");
    // What only show has is laid on.
    expect(el.querySelector("[data-corrections]")?.textContent).toContain("Calibration scorer belongs here");
    // The detail row is not a second copy of the priority.
    const detail = (useInboxStore.getState() as any).priorityDetails[DETAIL._id];
    expect(Object.keys(detail).sort()).toEqual(["_cachedAt", "_id", "corrections", "shipped_sessions", "short_id"]);
    // Pinned while the page shows it.
    expect(isDetailPinned("priorityDetails", DETAIL._id)).toBe(true);
    // A rename paints through the list row, before any server push.
    await act(async () => { void (useInboxStore.getState() as any).renamePriorityTitle("pri-60", "Priorities for Union, renamed").catch(() => {}); });
    await page.waitFor(() => el.querySelector("h1")?.textContent === "Priorities for Union, renamed");
    expect(el.querySelector("h1")?.textContent).toBe("Priorities for Union, renamed");
  } finally {
    await page.unmount();
    useInboxStore.getState().syncTable("priorities", [] as any);
  }
  expect(isDetailPinned("priorityDetails", DETAIL._id)).toBe(false);
});

test("a teammate's priority: its owner by the title, its title is no rename, and its ⋯ holds no Rename", async () => {
  answers["priorities:show"] = { ...DETAIL, mine: false, owner: "Sam Teammate", person_pos: 3, rank_source: "person" };
  const page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-page]"));
    const el = page.container;
    // Their face and name: the initial is theirs.
    const owner = el.querySelector("header [data-priority-owner]")!;
    expect(owner.textContent).toBe("SSam Teammate");
    expect(owner.querySelector("[data-owner-face]")?.getAttribute("aria-label")).toBe("Sam Teammate");
    await act(async () => { el.querySelector("h1")!.dispatchEvent(new (window as any).MouseEvent("dblclick", { bubbles: true })); });
    expect(el.querySelector("[data-rename-input]")).toBeNull();
    await act(async () => { el.querySelector('[data-priority-menu="pri-60"]')!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    // Anyone may copy its link or share it.
    expect([...document.querySelectorAll('[role="menuitem"]')].map((n) => n.getAttribute("data-act"))).toEqual(["copy-link", "share"]);
  } finally {
    await page.unmount();
    answers["priorities:show"] = DETAIL;
  }
});

test("a refusal drops the cached detail: the page and the pill read not found", async () => {
  let page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  await page.waitFor(() => !!page.container.querySelector("[data-priority-page]"));
  await page.unmount();
  expect((useInboxStore.getState() as any).priorityDetails[DETAIL._id]).toBeDefined();
  answers["priorities:show"] = null;
  try {
    page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
    await page.waitFor(() => page.text().includes("No priority"));
    expect(page.text()).toContain("No priority pri-60 you can see");
    expect(page.container.querySelector("[data-priority-page]")).toBeNull();
    expect((useInboxStore.getState() as any).priorityDetails[DETAIL._id]).toBeUndefined();
    await page.unmount();
    page = await inRouter(<p>See <EntityIdPill shortId="pri-60" /> and</p>);
    expect(page.container.querySelector("[data-priority-pill]")).toBeNull();
    expect(page.text()).not.toContain("Priorities for Union");
    await page.unmount();
  } finally {
    answers["priorities:show"] = DETAIL;
  }
});

test("the render gallery's priority shows its Needs you, and the real server's refusal leaves its client-keyed row", async () => {
  const records = renderGalleryRecords(NOW, VIEWER_ID, `team:${TEAM_ID}`, fixtureId("galleryconv"));
  // Its asking session, as the sidebar files it under Needs You.
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [GALLERY_PRIORITY.asking]: { _id: GALLERY_PRIORITY.asking, title: "Priorities feature build", ...asking } } }));
  useInboxStore.getState().syncTable("priorityDetails", records.priorityDetails as any, { isDelta: true });
  answers["priorities:show"] = null;
  try {
    const page = await inRouter(<EntityObjectCard refId={GALLERY_PRIORITY.short} count={1} />);
    await page.waitFor(() => !!page.container.querySelector('[data-entity-card="priority"]'));
    const card = page.container.querySelector('[data-entity-card="priority"]')!;
    expect(card.querySelector('li[data-item="jx7pri9"][data-state="needs_you"] a')?.getAttribute("href")).toBe(`/conversation/${GALLERY_PRIORITY.asking}`);
    // The owner's face (no picture, so their initial) and the rank badge.
    expect(card.querySelector("[data-rank-mark]")?.textContent).toBe("7");
    expect(card.querySelector("[data-owner-face]")?.textContent).toBe("D");
    await page.unmount();
  } finally {
    answers["priorities:show"] = DETAIL;
  }
});

test("the page without corrections has no Corrections section; a priority the viewer cannot read says so", async () => {
  answers["priorities:show"] = { ...DETAIL, corrections: [], correction_pending: false };
  let page = await inRouter(<PriorityPage id="pri-60" />, "/priorities/pri-60");
  try {
    await page.waitFor(() => !!page.container.querySelector("[data-priority-page]"));
    expect(page.container.querySelector("[data-corrections]")).toBeNull();
  } finally {
    await page.unmount();
  }
  useInboxStore.setState({ priorityDetails: {} } as any);
  answers["priorities:show"] = null;
  page = await inRouter(<PriorityPage id="pri-61" />, "/priorities/pri-61");
  try {
    await page.waitFor(() => page.text().includes("No priority"));
    expect(page.text()).toContain("No priority pri-61 you can see");
  } finally {
    await page.unmount();
    answers["priorities:show"] = DETAIL;
  }
});
