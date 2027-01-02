// The exact counts the perf benches (perf/web.bench.ts) hold, asserted
// (scripts/perf-budgets.sh). It runs under plain `bun`, not `bun test`: the
// test preload stands in for the diff viewer, and the budgets must hold for
// the modules strobe times. A
// count here has one right value: what the action must cost, independent of
// machine speed. Counts that follow wall time (commits and layout reads while
// the transcript's interval timers tick) are left to the A/B comparison.
// A failure prints what changed (the store keys written, the Convex
// functions asked); if the new value is intended, change it here and say why
// in the change.
// Each workload runs in a fresh process, as strobe runs every block: a world
// built earlier in the process (a module clock, a warmed cache) would leak
// into the next one's counts. The processes run a few at once, since each uses
// one core and shares nothing with the others; each one's output prints whole,
// in the order below.
import { deepStrictEqual } from "node:assert/strict";
import { availableParallelism } from "node:os";
import type { Report, Workload } from "./harness";

const PRIORITIES: Workload[] = ["priorities-load", "priorities-chip", "priorities-groupby", "priorities-compact", "priorities-compact-off", "priorities-heartbeat", "priorities-heartbeat-linked", "priorities-stream", "priorities-clock", "priorities-clock-inbox", "priorities-push", "priorities-push-unseen", "priorities-filter", "priorities-sort", "priorities-type", "priorities-focus", "priorities-pick"];
const only = process.argv[2] as Workload | undefined;
if (!only) {
  const workloads = ["switch", "switch-with-rail", "append", "inbox-load", "inbox-heartbeat", "inbox-load-modern", "inbox-heartbeat-modern", "inbox-selection-pointer", "inbox-load-owners", "inbox-heartbeat-owners", "inbox-owners-push", "inbox-priorities-pref", "diff", ...PRIORITIES];
  const queue = workloads.map((workload) => ({ workload, done: Promise.withResolvers<{ out: string; ok: boolean }>() }));
  const waiting = [...queue];
  for (let i = 0; i < Math.min(4, availableParallelism()); i++) {
    void (async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        const child = Bun.spawn(["bun", import.meta.path, next.workload], { stdout: "pipe", stderr: "pipe" });
        const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        next.done.resolve({ out: out + err, ok: code === 0 });
      }
    })();
  }
  let failed = 0;
  for (const { done } of queue) {
    const { out, ok } = await done.promise;
    process.stdout.write(out);
    if (!ok) failed++;
  }
  process.exit(failed ? 1 : 0);
}
const { reset, run, setup } = await import("./harness");

const failures: string[] = [];
async function test(workload: Workload, name: string, fn: () => Promise<void>) {
  if (workload !== only) return;
  const t0 = performance.now();
  try {
    await fn();
    console.log(`pass  ${name} (${((performance.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n${err instanceof Error ? err.message : String(err)}`);
  }
}
const expect = (actual: unknown) => ({ toEqual: (expected: unknown) => deepStrictEqual(actual, expected), toBe: (expected: unknown) => deepStrictEqual(actual, expected) });

const pick = (r: Report, keys: string[]) => Object.fromEntries(keys.map((k) => [k, r.counts[k]]));

async function twice(): Promise<Report[]> {
  const out: Report[] = [];
  for (let i = 0; i < 2; i++) {
    out.push(await run());
    await reset();
  }
  return out;
}

await test("switch", "a warm conversation switch fetches no history and opens the same 15 subscriptions each way", async () => {
  await setup("switch");
  // A third switch two minutes later on the wall clock: every age the pane
  // draws is measured from the fixtures' instant, so a slow host that lets a
  // minute pass between paints counts the same as a fast one. A wall-clock age
  // on this path fails here every time (22), not only when CI runs slow.
  const realNow = Date.now;
  const later = async () => { Date.now = () => realNow() + 130_000; try { return await run(); } finally { Date.now = realNow; } };
  for (const r of [...await twice(), await later()]) {
    expect({ ...pick(r, ["convexQueries", "convexActions", "convexSubscribes", "storeWrites", "domMutations"]), asked: r.detail.query }).toEqual({
      // A cached window of 200 rows needs no snapshot, backfill or reread.
      convexQueries: 0, convexActions: 0, asked: [],
      // The destination's live queries (tail, meta, watermark, pane chrome).
      // The "you stopped here" read is not one: session_recap is off here.
      convexSubscribes: 15,
      // A closed comment rail publishes no width on entry or cleanup.
      storeWrites: 0,
      // The pane swaps its subtrees; nothing else on the page moves. Six rows
      // of overscan each side (ConversationView) set how many it mounts.
      domMutations: 21,
    });
  }
});

await test("switch-with-rail", "switching through the store updates the rail and conversation with one write", async () => {
  await setup("switch-with-rail");
  for (const r of await twice()) expect(pick(r, ["storeWrites", "domMutations", "convexSubscribes", "convexQueries"])).toEqual({ storeWrites: 1, domMutations: 23, convexSubscribes: 15, convexQueries: 0 });
});

await test("switch-with-rail", "the destination stays pinned when its last row grows after a switch", async () => {
  const { act } = await import("react");
  await run();
  const feed = document.querySelector<HTMLElement>("[data-sv-feed]")!;
  const spacer = feed.querySelector<HTMLElement>('div[style*="position: relative"][style*="height"]')!;
  const height = spacer.style.height;
  const gap = () => feed.scrollHeight - feed.clientHeight - feed.scrollTop;
  try {
    expect(gap()).toBe(0);
    spacer.style.height = (parseFloat(height) + 209) + "px";
    expect(gap()).toBe(209);
    // Returning to a visible tab asks the active hold to check the new height.
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    expect(gap()).toBe(0);
  } finally {
    spacer.style.height = height;
  }
});

await test("switch", "an open comment rail transfers its width on a switch and releases it on close", async () => {
  const { act } = await import("react");
  const { useInboxStore } = await import("../store/inboxStore");
  const original = useInboxStore.getState().workspace;
  try {
    await act(async () => {
      useInboxStore.setState({ workspace: { ...original, context: { ...original.context, pane: { kind: "comments", ref: "perf" }, presentation: "split", size: 384 } } });
    });
    await reset();
    const before = Object.entries(useInboxStore.getState().commentRailWidth);
    expect(before.length).toBe(1);
    expect(before[0][1]).toBe(384);
    await run();
    const after = Object.entries(useInboxStore.getState().commentRailWidth);
    expect(after.length).toBe(1);
    expect(after[0][1]).toBe(384);
    expect(after[0][0] === before[0][0]).toBe(false);
  } finally {
    await act(async () => { useInboxStore.setState({ workspace: original }); });
    await reset();
  }
  expect(useInboxStore.getState().commentRailWidth).toEqual({});
});

await test("switch", "comment readers follow synced edits and keep conversations separate", async () => {
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useInboxStore } = await import("../store/inboxStore");
  const { useConversationCommentRows } = await import("../hooks/useConversationCommentsSync");
  const saved = useInboxStore.getState().comments;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const row = { _id: "perf-comment", conversation_id: "perf-one", user_id: "reader", created_at: 1, content: "before" };
  function Reader({ id }: { id: string }) {
    return createElement("p", null, useConversationCommentRows(id).map(r => r.content).join("|"));
  }
  try {
    await act(async () => {
      useInboxStore.getState().syncTable("comments", [row]);
      root.render(createElement("div", null, createElement(Reader, { id: "perf-one" }), createElement(Reader, { id: "perf-two" })));
    });
    expect([...host.querySelectorAll("p")].map(p => p.textContent)).toEqual(["before", ""]);
    await act(async () => {
      useInboxStore.getState().syncTable("comments", [{ ...row, content: "after" }, { ...row, _id: "perf-other-comment", conversation_id: "perf-two", content: "other" }]);
    });
    await reset();
    expect([...host.querySelectorAll("p")].map(p => p.textContent)).toEqual(["after", "other"]);
  } finally {
    await act(async () => { root.unmount(); useInboxStore.setState({ comments: saved }); });
    host.remove();
  }
});

await test("switch", "pending decision readers follow sync updates without mixing sessions", async () => {
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useInboxStore } = await import("../store/inboxStore");
  const { usePendingDecisionItems } = await import("../hooks/useDecisionQueue");
  const saved = useInboxStore.getState().sessionDecisions;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const row = { _id: "perf-ask", conversation_id: "perf-one", session_id: "s", question: "Before", options: [], blocking: true, status: "pending", created_at: 1 };
  function Reader({ id }: { id: string }) {
    return createElement("p", null, usePendingDecisionItems(id).map(r => r.question).join("|"));
  }
  try {
    await act(async () => {
      useInboxStore.getState().syncTable("sessionDecisions", [row] as any);
      root.render(createElement("div", null, createElement(Reader, { id: "perf-one" }), createElement(Reader, { id: "perf-two" })));
    });
    expect([...host.querySelectorAll("p")].map(p => p.textContent)).toEqual(["Before", ""]);
    await act(async () => {
      useInboxStore.getState().syncTable("sessionDecisions", [{ ...row, status: "answered", updated_at: 2 }, { ...row, _id: "perf-other-ask", conversation_id: "perf-two", question: "Other" }] as any);
    });
    await reset();
    expect([...host.querySelectorAll("p")].map(p => p.textContent)).toEqual(["", "Other"]);
  } finally {
    await act(async () => { root.unmount(); useInboxStore.setState({ sessionDecisions: saved }); });
    host.remove();
  }
});

await test("append", "a message arriving in an open conversation writes the store once and asks the server for nothing", async () => {
  await setup("append");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "convexQueries", "convexActions", "convexMutations", "convexSubscribes"]), asked: r.detail.query }).toEqual({
      // The merge that carries the row in; drawing it writes nothing back.
      storeWrites: 1,
      // The transcript already holds its window: a new row opens no query
      // and fetches no history.
      convexQueries: 0, convexActions: 0, convexMutations: 0, convexSubscribes: 0, asked: [],
    });
  }
});

await test("inbox-load", "the inbox over 5,000 sessions draws a bounded list and asks the server for nothing but its one query", async () => {
  await setup("inbox-load");
  for (const r of await twice()) {
    expect(pick(r, ["cards", "convexQueries", "convexSubscribes", "convexMutations"])).toEqual({
      // GLOBAL_CARD_BUDGET plus the active row the panel always keeps.
      cards: 51,
      // usageCalibration:get. The trigger feed (agentTasks:webList, armed rows
      // plus a recent tail) now comes through the store feeder useSyncTriggers,
      // which holds at "skip" until auth settles; the harness never settles auth,
      // so it is not counted here (ct-92571, 2026-11-12: the old direct
      // subscription read the complete trigger history).
      convexQueries: 0, convexSubscribes: 1, convexMutations: 0,
    });
  }
});

await test("inbox-heartbeat", "a heartbeat on a drawn session re-renders nothing in a 5,000-session inbox", async () => {
  await setup("inbox-heartbeat");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "commits", "domMutations", "layoutReads"]), rendered: r.detail.rendered, storeKeys: r.detail.storeKeys }).toEqual({ storeKeys: ["sessions", "sessionsProjection"], storeWrites: 1, commits: 0, domMutations: 0, layoutReads: 0, rendered: [] });
  }
});

await test("inbox-heartbeat", "a rename that arrives through the feed reaches its card", async () => {
  const { act } = await import("react");
  const { useInboxStore } = await import("../store/inboxStore");
  const id = document.querySelector("[data-session-id]")!.getAttribute("data-session-id")!;
  await act(async () => {
    const row = useInboxStore.getState().sessions[id] as any;
    useInboxStore.getState().syncTable("sessions", [{ ...row, title: "Renamed by the server" }] as any, { isDelta: true } as any);
  });
  await reset();
  expect(document.querySelector(`[data-session-id="${id}"] [data-sv-title]`)?.textContent).toBe("Renamed by the server");
});

// The Modern style draws its own card (ModernSessionCardView) and section
// header over the same panel: the same bounded list, the same two queries, and
// a heartbeat still re-renders nothing.
await test("inbox-load-modern", "in the Modern style the inbox over 5,000 sessions draws the same bounded list with the same one query", async () => {
  await setup("inbox-load-modern");
  for (const r of await twice()) {
    expect(pick(r, ["cards", "convexQueries", "convexSubscribes", "convexMutations"])).toEqual({
      cards: 51,
      convexQueries: 0, convexSubscribes: 1, convexMutations: 0,
    });
  }
});

await test("inbox-heartbeat-modern", "in the Modern style a heartbeat on a drawn session re-renders nothing", async () => {
  await setup("inbox-heartbeat-modern");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "commits", "domMutations", "layoutReads"]), rendered: r.detail.rendered, storeKeys: r.detail.storeKeys }).toEqual({ storeKeys: ["sessions", "sessionsProjection"], storeWrites: 1, commits: 0, domMutations: 0, layoutReads: 0, rendered: [] });
  }
});

await test("inbox-selection-pointer", "a route-owned rail ignores the inbox's separate remembered selection", async () => {
  await setup("inbox-selection-pointer");
  for (const r of await twice()) expect(pick(r, ["commits", "domMutations", "layoutReads"])).toEqual({ commits: 0, domMutations: 0, layoutReads: 0 });
});

await test("inbox-priorities-pref", "a /priorities view press writes its pref and the inbox beside it commits nothing", async () => {
  await setup("inbox-priorities-pref");
  for (const r of await twice()) {
    // Before the panel signed ui without page-local prefs: 1 commit, 51 CardBars re-rendered.
    expect({ ...pick(r, ["storeWrites", "commits", "domMutations", "layoutReads"]), rendered: r.detail.rendered, storeKeys: r.detail.storeKeys }).toEqual({ storeKeys: ["clientState"], storeWrites: 1, commits: 0, domMutations: 0, layoutReads: 0, rendered: [] });
  }
});

await test("inbox-heartbeat-modern", "in the Modern style a rename that arrives through the feed reaches its card", async () => {
  const { act } = await import("react");
  const { useInboxStore } = await import("../store/inboxStore");
  const id = document.querySelector("[data-session-id]")!.getAttribute("data-session-id")!;
  await act(async () => {
    const row = useInboxStore.getState().sessions[id] as any;
    useInboxStore.getState().syncTable("sessions", [{ ...row, title: "Renamed by the server" }] as any, { isDelta: true } as any);
  });
  await reset();
  expect(document.querySelector(`[data-session-id="${id}"] [data-sv-title]`)?.textContent).toBe("Renamed by the server");
  expect(document.querySelector(`[data-session-id="${id}"]`)?.getAttribute("data-mc")).toBe("card");
});

// The owners model: every session under it, each with an owners read the
// cards' faces draw. The same bounded list and one query, a heartbeat still
// re-renders nothing, and a push of the drawn cards' unchanged reads writes
// nothing at all.
await test("inbox-load-owners", "under the owners model the inbox over 5,000 sessions draws a bounded list with the same one query", async () => {
  await setup("inbox-load-owners");
  for (const r of await twice()) {
    // Every row is the viewer's to own here, so the sections fill to the
    // panel's whole GLOBAL_CARD_BUDGET (the plain inbox stops at 51).
    expect(pick(r, ["cards", "convexQueries", "convexSubscribes", "convexMutations"])).toEqual({ cards: 100, convexQueries: 0, convexSubscribes: 1, convexMutations: 0 });
  }
});

await test("inbox-heartbeat-owners", "under the owners model a heartbeat on a drawn session re-renders nothing", async () => {
  await setup("inbox-heartbeat-owners");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "commits", "domMutations", "layoutReads"]), rendered: r.detail.rendered }).toEqual({ storeWrites: 1, commits: 0, domMutations: 0, layoutReads: 0, rendered: [] });
  }
});

await test("inbox-owners-push", "a push of the drawn cards' unchanged owners reads writes nothing and re-renders nothing", async () => {
  await setup("inbox-owners-push");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "commits", "domMutations"]), keys: r.detail.storeKeys }).toEqual({ storeWrites: 0, commits: 0, domMutations: 0, keys: [] });
  }
});

await test("diff", "opening a long diff draws its first 150 rows in 2 commits and 18 DOM mutation records, with 32 layout reads and no store writes", async () => {
  await setup("diff");
  for (const r of await twice()) {
    expect({ ...pick(r, ["commits", "domMutations", "layoutReads", "storeWrites", "convexQueries", "convexSubscribes", "diffLines"]), reads: r.detail.layoutReadKinds }).toEqual({
      // PierreDiff mounts an empty host, finds the scroller around it in a
      // layout effect, and mounts the viewer under that scroller's
      // Virtualizer: two commits before paint.
      commits: 2,
      // The host going in, then the viewer's own draw in its shadow root.
      domMutations: 18,
      storeWrites: 0, convexQueries: 0, convexSubscribes: 0,
      // Windowed (components/diff/virtualizer.ts): the 800px viewport plus
      // 1,000px of overscan below it (the diff opens at the top) is 128 rows
      // of 22px, drawn in Pierre's blocks of 50: 150 rows, lines 1 to 145 and
      // the removed side of the 5 changes among them, of the file's 1,612.
      diffLines: 150,
      // Windowing reads layout. scrollRoot walks up to the scroller through
      // getComputedStyle (3 ancestors); Pierre's Virtualizer measures the
      // scroller's height and scrollHeight and the file's offset in it.
      layoutReads: 32,
      reads: ["getBoundingClientRect x23", "scrollHeight x4", "getComputedStyle x3", "offsetHeight x2"],
    });
  }
});

// /priorities over a busy account (harness setupPriorities: 150 priorities in
// four workspaces, 112 of them active and drawn, 300 linked sessions beside
// 2,000 unrelated ones). Recorded as a baseline on 2026-11-28 (pl-1154 wave
// 0), then tightened as wave 1 landed: PriorityBlock is memoized and every
// prop it takes keeps its identity while its row has nothing new to draw
// (usePriorityModels useRowModels, shared drag parts, `now` and the link
// lookups read only by an opened milestone, since gone), and the list's feeder renders
// apart from the page; the sections are one flat keyed list, so Group by
// moves rows. Counts still marked "wave 1" are the plan's to tighten. Change
// them in the change that moves them, and say why.
const renders = (r: Report, names: string[]) => Object.fromEntries(names.map((n) => [n, Number(r.detail.rendered.find((x) => x.startsWith(`${n} x`))?.split(" x")[1] ?? 0)]));
const mounts = (r: Report, names: string[]) => Object.fromEntries(names.map((n) => [n, Number(r.detail.mounted?.find((x) => x.startsWith(`${n} x`))?.split(" x")[1] ?? 0)]));
const ROWS = ["PrioritiesView", "PriorityBlock", "ItemRow", "DayStrip"];

// domNodes count one spacer per priority (PriorityBlock data-row-spacer): a full row's extra top space, so Compact
// never restyles the row itself. They also count one title span per priority (data-head-title): the box a mouse's ⋯
// floats in, so a title runs to the row's edge.
// And 5 per priority of the reader's own with no orchestrator: its goal line's Start orchestrator.
await test("priorities-load", "/priorities mounts 112 active priorities with one history read beside the list", async () => {
  await setup("priorities-load");
  for (const r of await twice()) {
    expect({ ...pick(r, ["commits", "storeWrites", "convexSubscribes", "convexQueries", "convexMutations", "priorities", "domNodes"]), rendered: renders(r, ROWS), radix: mounts(r, ["Popper", "HoverCard", "DropdownMenu"]) }).toEqual({
      // The first paint, then the page once each for the feeder saying its
      // first answer landed, the pass timing (the header) and the history
      // answer, with empty commits between. Only the history gives the list
      // anything new (each strip's typing): the memoized list renders once
      // (was 3), every row once. ct-109737: the toolbar's "?" legend and its eager tooltip's measuring commits are gone (was 6).
      // ct-123329: one more commit, which draws nothing: the page lets go of the history once read (usePriorityHistory),
      // where holding it live re-ran a 1.3 s query 27 times a minute for as long as the page stayed open (was 4).
      commits: 5,
      // pl-1199: each row draws its first open items (the harness's rows hold 4, some fewer behind items_cut), was 299 milestone lines.
      rendered: { PrioritiesView: 1, PriorityBlock: 112, ItemRow: 384, DayStrip: 112 },
      storeWrites: 0,
      // priorities.list, priorities.timing and priorities.history: one
      // history answer over every workspace serves the strips (was 7: a
      // history read per workspace besides). ct-111490: priorities.callLine,
      // the live line for the viewer's newest call (was 3).
      convexSubscribes: 4, convexQueries: 0, convexMutations: 0,
      priorities: 112,
      // wave 1: about 100 nodes per expanded priority, nothing windowed.
      // One flat list (was 11,481: a section, a group and a list per group).
      // "Where your messages went" draws each workspace's own lanes and its
      // share of unassigned typing (was every lane in every workspace, 11,454).
      // The search box, Filter and Sort add 20 (was 11,506).
      // pl-1156: the helping-on strip (5 lines and "+n more"), the headings' folds and person counts, Collapse all, nested headings' active counts (was 11,638).
      // pl-1154: the Completed timeline draws the 14 done priorities below the sections (header, spine, a node, head, meta and open polish line each), which sat in closed folds before (was 11,936).
      // ct-108871: Done and Polish milestones hidden until Show turns them on, one toolbar row, quieter headings (was 13,078).
      // the owner's hover actions on each of the viewer's 48 active rows (Snooze, Defer, Stash, Close), each tooltip and menu mounting on first hover (was 12,158).
      // pl-1199: flat item lines, each a whole-row link with its mark, title and meta, and a "N done" fold (was 13,060).
      // pl-1199 screen pass: a line's meta is its age alone (no state word, task id or Critical), a line without a ⋯ keeps its width with a spacer (was 13,802).
      // "N more" sits on the fold line: the 16 rows whose only fold part is "N more" draw the line's box around it (was 13,626).
      // ct-109787: a session line's ⋯ and the spacer that kept its width are gone (was 13,642).
      // ct-109737: each Completed entry draws what it left open under its head instead of a meta line, and the "?" legend is gone (was 12,106).
      // Clear finished on the 7 rows holding a done or idle session of the viewer's; an item's own actions mount on first hover (was 12,194).
      // "Where your messages went" and the Completed header's counts are gone (was 12,208).
      // ct-110213: New session joins the owner's open rows' hover actions (was 11,973).
      // ct-110204: Completed entries start folded, what they left open unmounted until the chevron; no Closed pill (was 12,165).
      // ct-111166: the last week's Completed entries start open, drawing what they left open (was 12,015).
      // ct-110988: the open rows' hover actions are New session, Mark done and Close; a goal line replaces the card and done lines (was 12,207).
      // ct-112439: the toolbar's Filter, Group and Sort faces draw no chevron (was 11,799).
      // ct-113396: History's header folds as Stashed's does: a button, a rule and a chevron (was 11,793).
      domNodes: 12037,
      // Radix roots mounted: the toolbar's four (Filter, Sort and Group by
      // are three; was two before Filter and Sort). Every strip shares one
      // day card (parts DayCardHost) and each ⋯, its Correct… and the
      // strip's tap card mount theirs when first used (was 1,758 Poppers:
      // 1,120 day cards, 241 menus, 240 Correct… popovers, 116 strip cards).
      // ct-109737: the "?" legend's tooltip is gone (was 71 Poppers).
      // "Where your messages went" and its 66 day parts are gone (was 70 Poppers).
      radix: { Popper: 4, HoverCard: 0, DropdownMenu: 4 },
    });
  }
});

await test("priorities-chip", "turning one workspace chip off re-renders none of the priorities still shown", async () => {
  await setup("priorities-chip");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "convexSubscribes", "priorities", "domNodes"]), keys: r.detail.storeKeys, rendered: renders(r, ROWS) }).toEqual({
      // The pref write (clientState.ui.priorities_view).
      storeWrites: 1, keys: ["clientState"], convexSubscribes: 0,
      // Clear all, the line saying what narrows the page and the off chip's × join while a workspace is hidden (was 8,400 before the filter bar).
      // pl-1156: the helping-on strip (5 lines and "+n more"), the headings' folds and person counts, Collapse all, nested headings' active counts (was 8,521).
      // pl-1154: the Completed timeline's entries outside the hidden workspace (was 8,748).
      // ct-108871: Done and Polish milestones hidden until Show turns them on, one toolbar row, quieter headings (was 9,573).
      // ct-109432: the hidden workspace's row leaves "Where your messages went" (-59); the hidden-by-filters foot is gone (-10) (was 8,906).
      // the owner's hover actions on each of the viewer's 48 active rows (Snooze, Defer, Stash, Close), each tooltip and menu mounting on first hover (was 8,837).
      // pl-1199: flat item lines with their "N done" folds (was 9,579).
      // ct-109787: a session line's ⋯ and its spacer are gone (was 9,823).
      // ct-109737: Completed entries draw what they left open; the "?" legend is gone (was 8,717).
      // "Where your messages went" and the Completed header's counts are gone (was 8,787).
      // ct-110213: New session joins the owner's open rows' hover actions (was 8,611).
      // ct-110204: Completed entries start folded; no Closed pill (was 8,771).
      // ct-111166: the last week's Completed entries start open (was 8,665).
      // ct-110988: the open rows' hover actions are New session, Mark done and Close; a goal line replaces the card and done lines (was 8,801).
      // ct-112439: the toolbar's faces draw no chevron (was 8,441).
      // ct-113396: History's header folds: a button, a rule and a chevron (was 8,437).
      priorities: 80, domNodes: 8641,
      // The 80 rows still shown keep every prop (was 80 renders: the link
      // lookups changed whenever the set of shown sessions did). The list
      // renders for the pref write and again for the address (the hidden
      // workspaces ride /priorities?hide=…; react-router lands its replace in a
      // transition of its own; in the app's tabs both are store writes).
      rendered: { PrioritiesView: 2, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
    });
  }
});

await test("priorities-groupby", "switching Group by to person moves every priority without mounting or re-rendering one", async () => {
  await setup("priorities-groupby");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "convexSubscribes", "priorities", "domNodes"]), keys: r.detail.storeKeys, rendered: renders(r, ROWS), mounted: mounts(r, ROWS) }).toEqual({
      storeWrites: 1, keys: ["clientState"], convexSubscribes: 0,
      // +1: the picker's off-default dot (PrioritiesToolbar).
      // pl-1156: the helping-on strip (5 lines and "+n more"), the headings' folds and person counts, Collapse all, nested headings' active counts (was 11,670).
      // pl-1154: the Completed timeline under the sections (was 11,880).
      // ct-108871: Done and Polish milestones hidden until Show turns them on, one toolbar row, quieter headings (was 13,022).
      // the owner's hover actions on each of the viewer's 48 active rows (Snooze, Defer, Stash, Close), each tooltip and menu mounting on first hover (was 12,192).
      // pl-1199: flat item lines with their "N done" folds (was 13,094).
      // ct-109787: a session line's ⋯ and its spacer are gone (was 13,676).
      // ct-109737: Completed entries draw what they left open; the "?" legend is gone (was 12,140).
      // "Where your messages went" and the Completed header's counts are gone (was 12,242).
      // ct-110213: New session joins the owner's open rows' hover actions (was 12,007).
      // ct-110204: Completed entries start folded; no Closed pill (was 12,199).
      // ct-111166: the last week's Completed entries start open (was 12,049).
      // ct-110988: the open rows' hover actions are New session, Mark done and Close; a goal line replaces the card and done lines (was 12,241).
      // ct-112439: the toolbar's faces draw no chevron (was 11,833).
      // ct-113396: History's header folds: a button, a rule and a chevron (was 11,827).
      priorities: 112, domNodes: 12071,
      // The sections are one flat keyed list (PrioritySections), so each
      // block keeps its identity and only moves; only headings mount (was
      // 112 PriorityBlock, 299 MilestoneRow and 112 DayStrip mounts).
      rendered: { PrioritiesView: 1, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
      mounted: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
    });
  }
});

// Compact hides every drawn row's items and keeps them mounted
// (PriorityBlock), so both presses mount nothing once drawn: Compact off
// once mounted all 299 milestone lines again (~150-240 ms in Chrome).
for (const [workload, what] of [["priorities-compact", "Compact hides every priority's items in one render"], ["priorities-compact-off", "Compact off shows every priority's items without mounting one"]] as const) {
  await test(workload, what, async () => {
    await setup(workload);
    for (const r of await twice()) {
      expect({ ...pick(r, ["storeWrites", "domMutations", "priorities", "domNodes"]), keys: r.detail.storeKeys, rendered: renders(r, ROWS), mounted: mounts(r, ROWS) }).toEqual({
        // Each block's classes and its items' hidden flag; the items stay in the DOM, hidden. ct-109737: each of
        // the 14 Completed entries' leftovers flips its hidden flag the same way (was 338). ct-110205: each active row's
        // days label goes in with Compact and out without it (was 352). ct-111166: the last week's Completed
        // entries start open, so their leftovers flip their hidden flag and their chevrons go (was 464).
        storeWrites: 1, keys: ["clientState"], domMutations: 478,
        // pl-1156: the helping-on strip (5 lines and "+n more"), the headings' folds and person counts, Collapse all, nested headings' active counts (was 11,638).
        // pl-1154: the Completed timeline under the sections (was 11,936).
        // ct-108871: Done and Polish hidden by default; Compact on draws View options' dot (was 13,078 both).
        // the owner's hover actions on each of the viewer's 48 active rows (Snooze, Defer, Stash, Close), each tooltip and menu mounting on first hover (was 12,159 and 12,158).
        // pl-1199: flat item lines with their "N done" folds (was 13,061 and 13,060).
        // ct-109787: a session line's ⋯ and its spacer are gone (was 13,643 and 13,642).
        // ct-109737: Completed entries draw what they left open; the "?" legend is gone (was 12,107 and 12,106).
        // "Where your messages went" and the Completed header's counts are gone (was 12,209 and 12,208).
        // ct-110213: New session joins the owner's open rows' hover actions (was 11,974 and 11,973).
        // ct-110204: Completed entries start folded; Compact also drops their chevrons (was 12,166 and 12,165).
        // ct-110205: Compact draws each active row's days (was 11,974 compact).
        // ct-111166: the last week's Completed entries start open; compact keeps what they left open mounted, hidden (was 12,086 and 12,015).
        // ct-110988: the open rows' hover actions are New session, Mark done and Close; a goal line replaces the card and done lines (was 12,278 and 12,207).
        // ct-112439: the toolbar's faces draw no chevron (was 11,870 and 11,799).
        // ct-113396: History's header folds: a button, a rule and a chevron (was 11,864 and 11,793).
        priorities: 112, domNodes: workload === "priorities-compact" ? 12108 : 12037,
        // Every block's shape changes; its items and strip are memoized and keep (was 112 DayStrip).
        rendered: { PrioritiesView: 1, PriorityBlock: 112, ItemRow: 0, DayStrip: 0 },
        mounted: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
      });
    }
  });
}

// A heartbeat or a streamed message, on an unrelated session or a linked one
// whose mark it leaves alone: the store takes the row, the page renders
// nothing (usePriorityLiveStates wakes on its signatures alone).
for (const [workload, what] of [["priorities-heartbeat", "a heartbeat on an unrelated session"], ["priorities-heartbeat-linked", "a heartbeat on a linked session"], ["priorities-stream", "a message streaming into a linked session"]] as const) {
  await test(workload, `${what} re-renders nothing on /priorities`, async () => {
    await setup(workload);
    for (const r of await twice()) {
      expect({ ...pick(r, ["storeWrites", "commits", "domMutations", "layoutReads"]), keys: r.detail.storeKeys, rendered: r.detail.rendered }).toEqual({ storeWrites: 1, keys: ["sessions"], commits: 0, domMutations: 0, layoutReads: 0, rendered: [] });
    }
  });
}

for (const [workload, what] of [["priorities-clock", "the 30 s page clock"], ["priorities-clock-inbox", "the 15 s inbox clock"]] as const) await test(workload, `a tick of ${what} commits nothing on /priorities`, async () => {
  await setup(workload);
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "commits", "domMutations"]), rendered: renders(r, ROWS) }).toEqual({
      storeWrites: 0, commits: 0, domMutations: 0,
      // The list reads the clock only for the local day (useNowWhen), and
      // the live marks place again on each inbox tick and re-render only
      // when a mark would change (was 1 commit: the page, ~11 ms of React).
      rendered: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
    });
  }
});

await test("priorities-push", "a priorities.list read that renames one priority re-renders the page once and that priority alone", async () => {
  await setup("priorities-push");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "domMutations", "convexSubscribes"]), keys: r.detail.storeKeys, rendered: renders(r, ROWS) }).toEqual({
      // The list is read on a clock (usePriorityFeeds LIST_EVERY_MS), so each new answer is one ask.
      storeWrites: 1, keys: ["priorities"], convexSubscribes: 1,
      // The title's text node and its link's title attribute; pri-41 is a
      // teammate's and among the strip's first five, so its title also
      // changes in its helping-on line's text, title and aria-label
      // (pl-1156; was 3).
      domMutations: 6,
      // Once, for the store write; only pri-41's block has anything new (was
      // the page twice, the feeder's query state lived in it, and 224 rows:
      // withLiveRanks made the viewer's re-ranked rows new objects on each call).
      // pl-1199: pri-41's lines take its row, so its 4 item lines render (was 3 milestone lines).
      rendered: { PrioritiesView: 1, PriorityBlock: 1, ItemRow: 4, DayStrip: 1 },
    });
  }
});

await test("priorities-push-unseen", "a priorities.list read that changes nothing drawn renders only the feeder", async () => {
  await setup("priorities-push-unseen");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "domMutations", "commits"]), keys: r.detail.storeKeys, rendered: renders(r, [...ROWS, "PrioritiesPage", "PrioritiesFeed"]) }).toEqual({
      // Only a mapped session's updated_at moved (row.sessions): the store
      // takes it; usePriorities' signature does not wake.
      storeWrites: 1, keys: ["priorities"], domMutations: 0,
      // The feeder's own query state, in a child that draws nothing (was
      // PrioritiesPage and every block): it asks, takes the answer and rests,
      // four times a minute (was 1 commit a push, ~15 pushes a minute).
      commits: 3,
      rendered: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0, PrioritiesPage: 0, PrioritiesFeed: 3 },
    });
  }
});

// The filter bar (pl-1154 wave 2): a Filter pick, a sort change and typing a
// search, each through the real control. A row that stays keeps its element.
await test("priorities-filter", "picking a person in the Filter menu renders and mounts none of the priorities that stay", async () => {
  await setup("priorities-filter");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "convexSubscribes", "priorities", "domNodes"]), keys: r.detail.storeKeys, rendered: renders(r, ROWS), mounted: mounts(r, ROWS) }).toEqual({
      // The pref write (priorities_view.filters); the address rides the router.
      storeWrites: 1, keys: ["clientState"], convexSubscribes: 0,
      // Mate 1's eight active priorities stay; the other 104 go.
      // pl-1156: the helping-on strip (5 lines and "+n more"), the headings' folds and person counts, Collapse all, nested headings' active counts (was 1,078).
      // pl-1154: Mate 1's done priority in the Completed timeline (was 1,180).
      // No "hidden by filters" foot under the list (was 1,186).
      // ct-108871: Done and Polish milestones hidden until Show turns them on, one toolbar row, quieter headings (was 1,281).
      // The owner's hover actions on the rows that stay (was 1,176).
      // pl-1199: flat item lines with their "N done" folds (was 1,181).
      // ct-109787: a session line's ⋯ and its spacer are gone (was 1,297).
      // ct-109788: no face on a row while one person is picked (was 1,195).
      // "Where your messages went" and the Completed header's counts are gone (was 1,184).
      // ct-110204: Mate 1's Completed entry starts folded (was 949).
      // ct-111166: it completed in the last week, so it starts open again (was 939).
      // ct-112439: Group and Sort draw no chevron; a picked Filter never drew one (was 952).
      // ct-113396: History's header folds: a button, a rule and a chevron (was 948).
      priorities: 8, domNodes: 952,
      // The list renders for the pref and again for the address (as for a
      // chip); the eight rows that stay keep every prop.
      rendered: { PrioritiesView: 2, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
      mounted: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
    });
  }
});

await test("priorities-sort", "a sort change moves every priority without mounting one", async () => {
  await setup("priorities-sort");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "convexSubscribes", "priorities", "domNodes"]), keys: r.detail.storeKeys, rendered: renders(r, ROWS), mounted: mounts(r, ROWS) }).toEqual({
      storeWrites: 1, keys: ["clientState"], convexSubscribes: 0,
      // +1: the picker's off-default dot (PrioritiesToolbar).
      // pl-1156: the helping-on strip (5 lines and "+n more"), the headings' folds and person counts, Collapse all, nested headings' active counts (was 11,639).
      // pl-1154: the Completed timeline under the sections (was 11,937).
      // ct-108871: Done and Polish milestones hidden until Show turns them on, one toolbar row, quieter headings (was 13,079).
      // the owner's hover actions on each of the viewer's 48 active rows (Snooze, Defer, Stash, Close), each tooltip and menu mounting on first hover (was 12,158).
      // pl-1199: flat item lines with their "N done" folds (was 13,060).
      // ct-109787: a session line's ⋯ and its spacer are gone (was 13,642).
      // ct-109737: Completed entries draw what they left open; the "?" legend is gone (was 12,106).
      // "Where your messages went" and the Completed header's counts are gone (was 12,208).
      // ct-110213: New session joins the owner's open rows' hover actions (was 11,973).
      // ct-110204: Completed entries start folded; no Closed pill (was 12,165).
      // ct-111166: the last week's Completed entries start open (was 12,015).
      // ct-110988: the open rows' hover actions are New session, Mark done and Close; a goal line replaces the card and done lines (was 12,207).
      // ct-112439: the toolbar's faces draw no chevron (was 11,799).
      // ct-113396: History's header folds: a button, a rule and a chevron (was 11,793).
      priorities: 112, domNodes: 12037,
      // Only the viewer's 48 active rows render: their rank stops being a
      // drag handle (drag needs rank order). Their item lines are memoized
      // and keep (was 128 MilestoneRow renders, 14.6 ms of React).
      rendered: { PrioritiesView: 2, PriorityBlock: 48, ItemRow: 0, DayStrip: 0 },
      mounted: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
    });
  }
});

await test("priorities-type", "typing a search writes nothing to the store and renders none of the priorities that stay", async () => {
  await setup("priorities-type");
  for (const r of await twice()) {
    // Commits are left to the A/B comparison: the address write waits for a
    // 400 ms pause in typing, which a loaded machine can reach between keys.
    expect({ ...pick(r, ["storeWrites", "convexSubscribes", "priorities", "domNodes"]), keys: r.detail.storeKeys, rendered: renders(r, ROWS), mounted: mounts(r, ROWS) }).toEqual({
      storeWrites: 0, keys: [], convexSubscribes: 0,
      // The 28 active titles holding "broker fix" stay.
      // pl-1156: the helping-on strip (5 lines and "+n more"), the headings' folds and person counts, Collapse all, nested headings' active counts (was 3,212).
      // No "hidden by filters" foot under the list (was 3,202).
      // ct-108871: Done and Polish milestones hidden until Show turns them on, one toolbar row, quieter headings (was 3,612).
      // The owner's hover actions on the 28 rows that stay (was 3,192).
      // pl-1199: flat item lines with their "N done" folds (was 3,425).
      // ct-109787: a session line's ⋯ and its spacer are gone (was 3,632).
      // ct-109737: the "?" legend is gone (was 3,296).
      // "Where your messages went" and the Completed header's counts are gone (was 3,290).
      // ct-110213: New session joins the owner's open rows' hover actions (was 3,056).
      // ct-110988: the open rows' hover actions are New session, Mark done and Close; a goal line replaces the card and done lines (was 3,104).
      priorities: 28, domNodes: 3062,
      // Each key renders the list twice (the box's text, then the deferred
      // filter); no row that stays renders or mounts.
      rendered: { PrioritiesView: 20, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
      mounted: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
    });
  }
});

// The keyboard focus (pl-1156): virtual, a data-kb-focus attribute on the
// focused row's head or item line, passed only to the row that holds it.
await test("priorities-focus", "j twice re-renders only the two priorities the focus left and reached", async () => {
  await setup("priorities-focus");
  for (const r of await twice()) {
    expect({ ...pick(r, ["storeWrites", "convexSubscribes", "domMutations"]), keys: r.detail.storeKeys, rendered: renders(r, [...ROWS, "HelpingOnStrip"]), mounted: mounts(r, ROWS) }).toEqual({
      // Each move takes data-kb-focus and its outline class off one element and puts them on another.
      storeWrites: 0, keys: [], convexSubscribes: 0, domMutations: 8,
      // The page once per key. The first priority once (the focus leaves its
      // last item), the second twice (its head, then its first item); the two
      // item lines whose focus moved, each memoized (pl-1199; was 2 + 3
      // milestone lines). No other row, and not the helping-on strip.
      rendered: { PrioritiesView: 2, PriorityBlock: 3, ItemRow: 2, DayStrip: 0, HelpingOnStrip: 0 },
      mounted: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
    });
  }
});

// A pick from the pinned Priorities pane beside a conversation (ct-112372,
// replay rp-39550). The press focused the Priorities pane and moved the
// address to /priorities before the click opened the line beside it: the
// press wrote the tabs and rendered the page and all 112 priorities, and the
// click rendered them all again (2 PrioritiesView, 224 PriorityBlock a pick).
// Now the click focuses and opens in one update.
await test("priorities-pick", "a pick from the unfocused Priorities pane does nothing on the press and renders the list once", async () => {
  await setup("priorities-pick");
  for (const r of await twice()) {
    expect({ ...pick(r, ["pressCommits", "pressStoreWrites", "storeWrites"]), keys: r.detail.storeKeys, press: renders({ ...r, detail: { ...r.detail, rendered: r.detail.pressRendered } }, ROWS), rendered: renders(r, ROWS) }).toEqual({
      pressCommits: 0, pressStoreWrites: 0, press: { PrioritiesView: 0, PriorityBlock: 0, ItemRow: 0, DayStrip: 0 },
      // The click's focus and navigation: three writes, and only tabs changes.
      storeWrites: 3, keys: ["tabs"],
      // Once for the pick. The 7 item lines are the same 7 as before (6 on the press, 1 on the click).
      rendered: { PrioritiesView: 1, PriorityBlock: 112, ItemRow: 7, DayStrip: 2 },
    });
  }
});

process.exit(failures.length ? 1 : 0);
