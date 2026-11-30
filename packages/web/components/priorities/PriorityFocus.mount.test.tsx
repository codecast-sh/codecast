// The /priorities keyboard focus (components/priorities/usePriorityFocus),
// mounted in jsdom under the real shortcut provider, keys sent as keydown
// events. Proves: j/k and the arrows walk priorities and their drawn
// milestones in page order, rows alone in Compact, a folded heading as one
// stop; Enter opens a priority, resumes a milestone's live session or opens it
// in place, unfolds a heading; o resumes, s starts; / focuses the search box;
// Escape clears; a key with nothing to do falls through; the focus survives a
// push that drops its row and lands on the heading its group folds under; an
// inactive page answers nothing; the focused element scrolls into view; a walk
// takes DOM focus off a page control so Enter acts on the stop; DOM lookups
// stay inside the page root; inputs rebuilt every render do not loop.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityFocus.mount.test.tsx
import { beforeEach, describe, expect, test } from "bun:test";
import { installDom, installMissingBackend, mountSurface, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { ShortcutProvider } = await import("../../shortcuts");
const { usePriorityFocus } = await import("./usePriorityFocus");
const { buildModels, lastDays } = await import("../../lib/priorityList");
const { milestoneStartHref } = await import("../../lib/priorities");
type SectionItem = import("../../lib/prioritySections").SectionItem;
type PriorityRow = import("../../lib/priorities").PriorityRow;

const NOW = Date.now();
const DAYS = lastDays(10, NOW);
const step = (key: string, over: Record<string, unknown> = {}) => ({ key, title: `Step ${key}`, tier: "critical" as const, tier_set_by: "pass" as const, refs: [], done: false, ...over });
const session = (id: string, state: string) => ({ short_id: id, conversation_id: `conv-${id}`, title: `Session ${id}`, state, mine: true, workflow: false, why: ["mapped" as const], last_active_at: NOW - 60_000 });
const link = (key: string, sessions: unknown[] = []) => ({ key, sessions, sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false });
function row(short_id: string, rank: number, over: Record<string, unknown> = {}): PriorityRow {
  return {
    _id: `id-${short_id}`, short_id, title: `Title ${short_id}`, summary: "", status: "active", rank, person_pos: null, ai_rank: null, rank_source: "ai",
    status_set_by: "pass", serves: null, steps: [], counts: { critical_done: 0, critical_total: 0 }, workspace: "team:a", user_id: "me", owner: "Dana Viewer",
    owner_image: null, mine: true, first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [],
    correction_pending: false, ...over,
  } as PriorityRow;
}

// p1 draws two milestones (s1 with a live session, s2 with none; the polish s3 is not drawn), p2 none (its one is done), p3 one.
const P1 = row("p1", 1, { steps: [step("s1"), step("s2"), step("s3", { tier: "polish" })], links: [link("s1", [session("live", "working")])] });
const P2 = row("p2", 2, { steps: [step("s1", { done: true })] });
const P3 = row("p3", 3, { user_id: "u2", owner: "Ashot", mine: false, steps: [step("s1")] });
const heading = (key: string, level: "section" | "group"): SectionItem => ({ kind: "heading", key, level, mark: null, name: key });
const rowItem = (r: PriorityRow, under: string[]): SectionItem => ({ kind: "row", key: r.short_id, row: r, under });
const MINE = ["ws:a", "ws:a/person:me"];
const ITEMS: SectionItem[] = [
  heading("ws:a", "section"),
  heading("ws:a/person:me", "group"), rowItem(P1, MINE), rowItem(P2, MINE),
  heading("ws:a/person:u2", "group"), rowItem(P3, ["ws:a", "ws:a/person:u2"]),
];
const ALL_STOPS = ["row:p1", "ms:p1/s1", "ms:p1/s2", "row:p2", "row:p3", "ms:p3/s1"];

type Props = {
  items: SectionItem[]; folded: ReadonlySet<string>; compact: boolean; active: boolean; search: boolean;
  /** A fresh openPast and models every render, as an unmemoized caller passes them. */
  unstable?: boolean;
  /** No page root (the ref not yet attached). */
  noRoot?: boolean;
  /** A button inside the page (Collapse all, say), counting its clicks. */
  control?: boolean;
};
const NONE: ReadonlySet<string> = new Set();
let calls: Array<[string, string]> = [];
let focused: string | null = null;
let renders = 0;
let controlClicks = 0;
let setProps!: (patch: Partial<Props>) => void;
const modelsOf = (items: readonly SectionItem[]) =>
  new Map(buildModels(items.flatMap((i) => (i.kind === "row" ? [i.row] : [])), undefined, () => undefined, DAYS).map((m) => [m.row.short_id, m]));

const NO_ROWS: never[] = [];
const NO_TIMELINE_FOLDS = { criticalOpen: new Set<string>(), polishClosed: new Set<string>() };

function Harness(initial: Props) {
  const [p, set] = React.useState(initial);
  setProps = (patch) => set((prev) => ({ ...prev, ...patch }));
  const memoModels = React.useMemo(() => modelsOf(p.items), [p.items]);
  const models = p.unstable ? modelsOf(p.items) : memoModels;
  const root = React.useRef<HTMLDivElement | null>(null);
  const noRoot = React.useRef<HTMLElement | null>(null);
  renders++;
  const focus = usePriorityFocus({
    items: p.items, folded: p.folded, compact: p.compact, models, openPast: p.unstable ? new Set<string>() : NONE, timeline: NO_ROWS, timelineFolds: NO_TIMELINE_FOLDS, active: p.active,
    root: p.noRoot ? noRoot : root,
    onUnfold: (k) => calls.push(["unfold", k]),
    onExpandMilestone: (k) => calls.push(["expand", k]),
    task: () => undefined,
    navigate: (href) => calls.push(["navigate", href]),
  });
  focused = focus.focused;
  return (
    <div ref={root}>
      {p.control && <button type="button" data-control onClick={() => { controlClicks++; }}>Collapse all</button>}
      {p.search && <input data-priorities-search />}
      {focus.focused && <div data-kb-focus={focus.focused} />}
    </div>
  );
}

async function page(over: Partial<Props> = {}) {
  return mountSurface(
    <ShortcutProvider>
      <Harness items={ITEMS} folded={NONE} compact={false} active search={false} {...over} />
    </ShortcutProvider>,
  );
}
/** Sends a keydown as a person would; true when a handler took it (the key did not fall through). */
async function press(key: string): Promise<boolean> {
  const e = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => { document.body.dispatchEvent(e); });
  return e.defaultPrevented;
}
async function walkTo(key: string) {
  for (let i = 0; i < 10 && focused !== key; i++) await press("j");
  expect(focused).toBe(key);
}
const update = async (patch: Partial<Props>) => act(async () => { setProps(patch); });

beforeEach(() => { calls = []; focused = null; renders = 0; controlClicks = 0; });

describe("the walk", () => {
  test("j/k and the arrows walk rows and their drawn milestones in page order, stopping at either end", async () => {
    const p = await page();
    try {
      const seen: Array<string | null> = [];
      for (let i = 0; i < ALL_STOPS.length + 1; i++) { await press(i % 2 ? "ArrowDown" : "j"); seen.push(focused); }
      expect(seen).toEqual([...ALL_STOPS, "ms:p3/s1"]);
      await press("k");
      expect(focused).toBe("row:p3");
      await press("ArrowUp");
      expect(focused).toBe("row:p2");
    } finally { await p.unmount(); }
  });

  test("k from no focus starts at the last stop", async () => {
    const p = await page();
    try {
      await press("k");
      expect(focused).toBe("ms:p3/s1");
    } finally { await p.unmount(); }
  });

  test("Compact walks the rows alone", async () => {
    const p = await page({ compact: true });
    try {
      const seen: Array<string | null> = [];
      for (let i = 0; i < 3; i++) { await press("j"); seen.push(focused); }
      expect(seen).toEqual(["row:p1", "row:p2", "row:p3"]);
    } finally { await p.unmount(); }
  });

  test("a folded heading is one stop in place of its rows", async () => {
    const p = await page({ folded: new Set(["ws:a/person:me"]) });
    try {
      const seen: Array<string | null> = [];
      for (let i = 0; i < 3; i++) { await press("j"); seen.push(focused); }
      expect(seen).toEqual(["head:ws:a/person:me", "row:p3", "ms:p3/s1"]);
    } finally { await p.unmount(); }
  });

  test("with nothing to walk, j falls through", async () => {
    const p = await page({ items: [heading("ws:a", "section")] });
    try {
      expect(await press("j")).toBe(false);
      expect(focused).toBeNull();
    } finally { await p.unmount(); }
  });
});

describe("Enter, o and s", () => {
  test("Enter on a priority opens its page", async () => {
    const p = await page();
    try {
      await walkTo("row:p2");
      expect(await press("Enter")).toBe(true);
      expect(calls).toEqual([["navigate", "/priorities/p2"]]);
    } finally { await p.unmount(); }
  });

  test("Enter on a milestone resumes its live session, else opens it in place", async () => {
    const p = await page();
    try {
      await walkTo("ms:p1/s1");
      await press("Enter");
      await press("j");
      await press("Enter");
      expect(calls).toEqual([["navigate", "/conversation/conv-live"], ["expand", "ms:p1/s2"]]);
    } finally { await p.unmount(); }
  });

  test("Enter on a folded heading unfolds it", async () => {
    const p = await page({ folded: new Set(["ws:a/person:me"]) });
    try {
      await walkTo("head:ws:a/person:me");
      await press("Enter");
      expect(calls).toEqual([["unfold", "ws:a/person:me"]]);
    } finally { await p.unmount(); }
  });

  test("o resumes a milestone's live session; on a priority or a milestone with none it falls through", async () => {
    const p = await page();
    try {
      expect(await press("o")).toBe(false);
      await walkTo("row:p1");
      expect(await press("o")).toBe(false);
      await press("j");
      expect(await press("o")).toBe(true);
      await press("j");
      expect(await press("o")).toBe(false);
      expect(calls).toEqual([["navigate", "/conversation/conv-live"]]);
    } finally { await p.unmount(); }
  });

  test("s opens the Start composer on an open milestone; on a priority it falls through", async () => {
    const p = await page();
    try {
      await walkTo("row:p1");
      expect(await press("s")).toBe(false);
      await press("j");
      await press("j");
      expect(await press("s")).toBe(true);
      const model = modelsOf(ITEMS).get("p1")!;
      const s2 = model.milestones.find((m) => m.key === "s2")!;
      expect(calls).toEqual([["navigate", milestoneStartHref(model.row, s2, () => undefined)]]);
    } finally { await p.unmount(); }
  });

  test("Enter with nothing focused falls through", async () => {
    const p = await page();
    try {
      expect(await press("Enter")).toBe(false);
      expect(calls).toEqual([]);
    } finally { await p.unmount(); }
  });
});

describe("search and Escape", () => {
  test("/ focuses the search box when there is one, and falls through when there is none", async () => {
    const without = await page();
    try { expect(await press("/")).toBe(false); } finally { await without.unmount(); }
    const p = await page({ search: true });
    try {
      expect(await press("/")).toBe(true);
      expect(document.activeElement?.hasAttribute("data-priorities-search")).toBe(true);
    } finally { await p.unmount(); }
  });

  test("with no page root, / falls through even beside a search box", async () => {
    const p = await page({ search: true, noRoot: true });
    try {
      expect(await press("/")).toBe(false);
      expect(document.activeElement?.hasAttribute("data-priorities-search")).toBe(false);
    } finally { await p.unmount(); }
  });

  test("Escape clears the focus, then falls through", async () => {
    const p = await page();
    try {
      await press("j");
      expect(await press("Escape")).toBe(true);
      expect(focused).toBeNull();
      expect(await press("Escape")).toBe(false);
    } finally { await p.unmount(); }
  });
});

describe("the focus across changes", () => {
  test("a push that drops the focused row moves to the next stop", async () => {
    const p = await page();
    try {
      await walkTo("row:p1");
      await update({ items: ITEMS.filter((i) => i.key !== "p1") });
      expect(focused).toBe("row:p2");
    } finally { await p.unmount(); }
  });

  test("folding the focused row's group lands on its heading", async () => {
    const p = await page();
    try {
      await walkTo("ms:p1/s1");
      await update({ folded: new Set(["ws:a/person:me"]) });
      expect(focused).toBe("head:ws:a/person:me");
    } finally { await p.unmount(); }
  });

  test("the focused element scrolls into view", async () => {
    const scrolled: Array<[string | null, unknown]> = [];
    const proto = window.HTMLElement.prototype as any;
    const before = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement, arg: unknown) { scrolled.push([this.getAttribute("data-kb-focus"), arg]); };
    const p = await page();
    try {
      await press("j");
      await press("j");
      expect(scrolled).toEqual([["row:p1", { block: "nearest" }], ["ms:p1/s1", { block: "nearest" }]]);
    } finally {
      await p.unmount();
      proto.scrollIntoView = before;
    }
  });
});

describe("DOM focus and the walk", () => {
  test("after a click on a page control, j moves off it, so Enter unfolds the heading instead of pressing the control again", async () => {
    const p = await page({ folded: new Set(["ws:a/person:me"]), control: true });
    try {
      const button = p.container.querySelector<HTMLButtonElement>("[data-control]")!;
      button.focus();
      button.click();
      expect([document.activeElement === button, controlClicks]).toEqual([true, 1]);
      await press("j");
      expect(focused).toBe("head:ws:a/person:me");
      expect(document.activeElement === button).toBe(false);
      expect(await press("Enter")).toBe(true);
      expect(calls).toEqual([["unfold", "ws:a/person:me"]]);
      expect(controlClicks).toBe(1);
    } finally { await p.unmount(); }
  });

  test("a control outside the page keeps DOM focus", async () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    const p = await page();
    try {
      outside.focus();
      await press("j");
      expect(focused).toBe("row:p1");
      expect(document.activeElement === outside).toBe(true);
    } finally {
      await p.unmount();
      outside.remove();
    }
  });
});

describe("inputs rebuilt every render", () => {
  test("a fresh openPast and models each render neither loop nor cost a pass per render", async () => {
    const p = await page({ unstable: true });
    try {
      expect(p.caught.concat(p.uncaught)).toEqual([]);
      const mounted = renders;
      expect(mounted).toBeLessThanOrEqual(3);
      await press("j");
      expect(focused).toBe("row:p1");
      await press("j");
      expect(focused).toBe("ms:p1/s1");
      // One render per move, with nothing extra for the rebuilt inputs.
      expect(renders - mounted).toBe(2);
      // An items array rebuilt with the same stops keeps the focus and adds one render, not two.
      const before = renders;
      await update({ items: [...ITEMS] });
      expect(focused).toBe("ms:p1/s1");
      expect(renders - before).toBe(1);
    } finally { await p.unmount(); }
  });
});

describe("an inactive page", () => {
  test("answers no key", async () => {
    const p = await page({ active: false });
    try {
      for (const key of ["j", "ArrowDown", "k", "Enter", "/", "Escape"]) expect({ key, took: await press(key) }).toEqual({ key, took: false });
      expect(focused).toBeNull();
    } finally { await p.unmount(); }
  });
});
