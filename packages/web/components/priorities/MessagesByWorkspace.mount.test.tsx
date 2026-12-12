// "Where your messages went" mounted in jsdom with the page's one history
// answer over every workspace: one row per workspace with messages, busiest
// first, its total by the name, each day a stack of 1–3, 4+ and no priority,
// and a segment's hover card. It asks the server for nothing itself.
// Run: cd packages/web && bun test --isolate components/priorities/MessagesByWorkspace.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import type { PriorityHistory, PriorityHistoryLane } from "@codecast/shared/contracts/priorities";
import { fixtureId, installDom } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;

const VIEWER = fixtureId("breakdownviewer");
const BUSY = fixtureId("busyteam");
const QUIET = fixtureId("quietteam");
const SILENT = fixtureId("silentteam");
const DARK = fixtureId("darkteam");
const DAYS = ["2026-11-24", "2026-11-25", "2026-11-26"];

const lane = (short_id: string, workspace: string, counts: number[], owner?: string): PriorityHistoryLane => ({
  key: short_id, short_id, title: short_id, status: "active", workspace, counts, total: counts.reduce((a, b) => a + b, 0), ...(owner ? { owner } : {}),
});
const unassigned = (counts: number[]): PriorityHistoryLane => ({ key: "unassigned", short_id: null, title: "Unassigned", status: null, counts, total: counts.reduce((a, b) => a + b, 0) });
/** One answer over every workspace, as the page holds it: each priority lane names its workspace, the unassigned lane is split by workspace. */
const HISTORY: PriorityHistory = {
  days: DAYS,
  lanes: [lane("pri-1", `team:${BUSY}`, [2, 0, 6]), lane("pri-5", `team:${BUSY}`, [0, 0, 2]), lane("pri-9", `team:${BUSY}`, [9, 9, 9], "Sam"), unassigned([1, 0, 2])],
  // Dark Co has Priorities off: its typing is never drawn.
  unassigned_by_workspace: { [`team:${BUSY}`]: [0, 0, 2], [`team:${QUIET}`]: [1, 0, 0], [`team:${DARK}`]: [50, 50, 50] },
};
/** What a render asked the server for: nothing, the page holds the answer. */
const asked: string[] = [];

const { getFunctionName } = await import("convex/server");
const convexReact = { ...(await import("convex/react")) };
afterAll(() => mock.module("convex/react", () => convexReact));
const record = (q: unknown) => { asked.push(getFunctionName(q as any)); return undefined; };
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: record,
  useQueries: (queries: Record<string, { query: unknown }>) => Object.fromEntries(Object.entries(queries).map(([key, q]) => [key, record(q.query)])),
}));

const React = await import("react");
const { act } = React as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { MessagesByWorkspace } = await import("./MessagesByWorkspace");

const ON = { priorities: true };
/** The viewer, their teams, and their priorities' ranks in every workspace (priorityRanks.mine), none of them the active one. */
function seed(teams: { _id: string; name: string; features?: Record<string, boolean> }[]) {
  useInboxStore.setState({ currentUser: { _id: VIEWER, name: "Dana" } } as any);
  useInboxStore.getState().syncTable("teams", teams as any);
  useInboxStore.getState().syncTable("priorityRanks", [
    { _id: "p1", short_id: "pri-1", workspace: `team:${BUSY}`, rank: 1 },
    { _id: "p5", short_id: "pri-5", workspace: `team:${BUSY}`, rank: 5 },
  ] as any);
  asked.length = 0;
}

test("one row per workspace with messages, busiest first, each day stacked 1–3 / 4+ / none, teammates' typing left out", async () => {
  seed([{ _id: QUIET, name: "Quiet Co", features: ON }, { _id: BUSY, name: "Busy Co", features: ON }, { _id: SILENT, name: "Silent Co", features: ON }, { _id: DARK, name: "Dark Co" }]);
  const page = await mountSurface(<MessagesByWorkspace days={DAYS} todayIndex={2} history={HISTORY} off={[]} />);
  try {
    const rows = [...page.container.querySelectorAll("[data-workspace]")];
    expect(rows.map((r) => r.getAttribute("data-workspace"))).toEqual([`team:${BUSY}`, `team:${QUIET}`]);
    // No read of its own: the history is the page's, the ranks the store's.
    expect(asked.filter((a) => a.startsWith("priorities:"))).toEqual([]);
    // Ranks come from the store; the sync host feeds them (DashboardLayout HostFeeders, useSyncPriorityRanks).
    expect(rows.map((r) => r.querySelector("[data-workspace-total]")!.textContent)).toEqual(["12", "1"]);
    const busyDays = [...rows[0].querySelectorAll("[data-day]")];
    expect(busyDays).toHaveLength(3);
    // On a narrow page a day drops out at the same width as in the rows' strips above, oldest first.
    busyDays.forEach((d, i) => expect(d.className).toContain(`[@container(max-width:${16 + 2 - i}rem)]:hidden`));
    const tiers = (d: Element) => [...d.querySelectorAll("[data-tier]")].map((t) => t.getAttribute("data-tier"));
    expect(busyDays.map(tiers)).toEqual([["top"], [], ["none", "rest", "top"]]);
    expect(busyDays.map((d) => d.getAttribute("aria-label"))).toEqual([
      "Tue, Nov 24: 2 messages, 1–3 2, 4+ 0, no priority 0",
      "Wed, Nov 25: 0 messages, 1–3 0, 4+ 0, no priority 0",
      "Thu, Nov 26: 10 messages, 1–3 6, 4+ 2, no priority 2",
    ]);
  } finally {
    await page.unmount();
  }
}, 30_000);

test("hovering a segment shows its tier, workspace, date and shares", async () => {
  seed([{ _id: QUIET, name: "Quiet Co", features: ON }, { _id: BUSY, name: "Busy Co", features: ON }]);
  const page = await mountSurface(<MessagesByWorkspace days={DAYS} todayIndex={2} history={HISTORY} off={[]} />);
  try {
    const top = page.container.querySelector(`[data-workspace="team:${BUSY}"]`)!.querySelectorAll("[data-day]")[2].querySelector('[data-tier="top"]')!;
    await act(async () => { top.parentElement!.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true })); });
    await page.waitFor(() => document.body.textContent!.includes("Priorities 1–3"), 2_000);
    const text = document.body.textContent!;
    // Today's card names its date, as every other day's does.
    expect(text).toContain("Busy Co · Thu, Nov 26");
    expect(text).not.toContain("Today");
    // 6 of Busy Co's 10 today, and of the 10 typed anywhere today.
    expect(text).toContain("Messages6");
    expect(text).toContain("Of Busy Co that day60%");
    expect(text).toContain("Of all that day60%");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("a tap on a segment (focus, as a touch screen gives it) opens the same card; the segment is no Tab stop", async () => {
  seed([{ _id: QUIET, name: "Quiet Co", features: ON }, { _id: BUSY, name: "Busy Co", features: ON }]);
  const page = await mountSurface(<MessagesByWorkspace days={DAYS} todayIndex={2} history={HISTORY} off={[]} />);
  try {
    const rest = page.container.querySelector(`[data-workspace="team:${BUSY}"]`)!.querySelectorAll("[data-day]")[2].querySelector('[data-tier="rest"]') as HTMLElement;
    expect(rest.getAttribute("tabindex")).toBe("-1");
    await act(async () => { rest.focus(); });
    await page.waitFor(() => document.body.textContent!.includes("Priorities 4+"), 2_000);
    expect(document.body.textContent).toContain("Busy Co · Thu, Nov 26");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("a workspace the page's filter hides is left out, and with every one hidden it draws nothing", async () => {
  seed([{ _id: QUIET, name: "Quiet Co", features: ON }, { _id: BUSY, name: "Busy Co", features: ON }]);
  const page = await mountSurface(<MessagesByWorkspace days={DAYS} todayIndex={2} history={HISTORY} off={[`team:${QUIET}`]} />);
  try {
    expect([...page.container.querySelectorAll("[data-workspace]")].map((r) => r.getAttribute("data-workspace"))).toEqual([`team:${BUSY}`]);
  } finally {
    await page.unmount();
  }
  const hidden = await mountSurface(<MessagesByWorkspace days={DAYS} todayIndex={2} history={HISTORY} off={[`team:${QUIET}`, `team:${BUSY}`]} />);
  try {
    expect(hidden.container.innerHTML).toBe("");
  } finally {
    await hidden.unmount();
  }
}, 30_000);

test("renders nothing until the page's history answers", async () => {
  seed([{ _id: BUSY, name: "Busy Co", features: ON }]);
  const page = await mountSurface(<MessagesByWorkspace days={DAYS} todayIndex={2} history={undefined} off={[]} />);
  try {
    expect(page.container.innerHTML).toBe("");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("renders nothing when no workspace has messages, or none has Priorities on", async () => {
  seed([{ _id: SILENT, name: "Silent Co", features: ON }, { _id: DARK, name: "Dark Co" }]);
  const page = await mountSurface(<MessagesByWorkspace days={DAYS} todayIndex={2} history={HISTORY} off={[]} />);
  try {
    expect(page.container.innerHTML).toBe("");
  } finally {
    await page.unmount();
  }
}, 30_000);
