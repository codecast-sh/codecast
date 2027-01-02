// The priorities feeders (hooks/usePriorityFeeds, hooks/usePriorities):
// /priorities' feeder and the inbox host's polled one make the identical
// priorities.list call, so neither snapshot drops the other's rows; the
// inbox's polls once now, every minute and on focus (at most once per 15 s),
// lands its answer in the store, skips while the page's feeder is
// mounted, and runs only while any workspace the viewer holds has Priorities
// on; the header's pass timing is its own small query, never the list.
// Run: cd packages/web && bun test --isolate hooks/usePriorities.feeders.test.tsx
import { afterEach, expect, jest, mock, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID } from "../test-helpers/missingBackend";

installDom("https://app.test/priorities");
/** What the server answers priorities.list with; each one-shot read (the poll) counts. */
let listReads = 0;
const ROW = { _id: "p-polled", short_id: "pri-77", title: "Polled", workspace: `team:${TEAM_ID}`, status: "active", rank: 1, items: [], sessions: [] };
const answers: Record<string, unknown> = {};
Object.defineProperty(answers, "priorities:list", { enumerable: true, get: () => { listReads++; return { priorities: [ROW], own_truncated: false, teammates_truncated: false, behind_by_ms: null, next_pass_at: null }; } });
await installMissingBackend({ answers });
await seedViewer();

const feeds: Array<{ name: string; args: unknown; every?: number }> = [];
const reads: Array<{ name: string; args: unknown }> = [];
const { getFunctionName } = await import("convex/server");
const realSync = { ...(await import("./useSyncCollection")) };
mock.module("./useSyncCollection", () => ({
  ...realSync,
  useSyncCollection: (key: string, ref: unknown, args: unknown, opts?: { every?: number }) => { feeds.push({ name: `${key}<-${getFunctionName(ref as any)}`, args, every: opts?.every }); return { ready: true }; },
}));
const realQuery = { ...(await import("./useQueryNoThrow")) };
mock.module("./useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: (ref: unknown, args: unknown) => { reads.push({ name: getFunctionName(ref as any), args }); return { data: undefined }; },
}));

const React = await import("react");
const { act } = React as any;
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../store/inboxStore");
const { usePriorityListMeta, useSyncInboxPriorities } = await import("./usePriorities");
const { FOCUS_GAP_MS, LIST_EVERY_MS, POLL_MS, useSyncPriorities } = await import("./usePriorityFeeds");

const setTeams = (features: Record<string, boolean>) => useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Active", role: "admin", features: { priorities: !!features.active } },
  { _id: "team-other", name: "Other", role: "member", features: { priorities: !!features.other } },
] as any);

/** Mounted with no timers of its own, so a test can run the clock by hand. */
async function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return { render: (next: React.ReactNode) => act(async () => { root.render(next); }), unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
/** Lets a poll's read resolve and land. */
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const tick = async (ms: number) => { jest.advanceTimersByTime(ms); await flush(); };

function Inbox() {
  useSyncInboxPriorities();
  usePriorityListMeta();
  return null;
}
function PageFeeder() {
  useSyncPriorities();
  return null;
}

afterEach(() => { jest.useRealTimers(); });

test("the page's feeder and the inbox host's poll ask for the identical list: every workspace", async () => {
  setTeams({ active: true });
  feeds.length = 0;
  const page = await mount(<PageFeeder />);
  await page.unmount();
  const lists = feeds.filter((f) => f.name === "priorities<-priorities:list");
  expect(lists.map((f) => f.args)).toEqual([{}]);
  // On a clock: held live, it re-runs on every message of any mapped session.
  expect(lists.map((f) => f.every)).toEqual([LIST_EVERY_MS]);
  // The inbox never subscribes: it reads one-shot.
  feeds.length = 0;
  listReads = 0;
  const inbox = await mount(<Inbox />);
  await flush();
  await inbox.unmount();
  expect(feeds.filter((f) => f.name === "priorities<-priorities:list")).toEqual([]);
  expect(listReads).toBe(1);
});

test("the inbox polls now, every minute and on focus at most once per 15 s, and each answer lands in the store", async () => {
  setTeams({ active: true });
  useInboxStore.getState().syncTable("priorities", [] as any);
  jest.useFakeTimers();
  listReads = 0;
  const inbox = await mount(<Inbox />);
  try {
    await flush();
    expect(listReads).toBe(1);
    expect(Object.keys((useInboxStore.getState() as any).priorities)).toContain("p-polled");
    await tick(POLL_MS - 1);
    expect(listReads).toBe(1);
    await tick(1);
    expect(listReads).toBe(2);
    // A focus right after a read adds nothing; one past the gap reads again.
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    await flush();
    expect(listReads).toBe(2);
    await tick(FOCUS_GAP_MS);
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    await flush();
    expect(listReads).toBe(3);
  } finally {
    await inbox.unmount();
  }
  // Unmounted, it stops.
  await tick(POLL_MS * 3);
  expect(listReads).toBe(3);
});

test("while the page's feeder is mounted the poll skips; once it goes, the next minute polls again", async () => {
  setTeams({ active: true });
  jest.useFakeTimers();
  const both = (page: boolean) => <>{page ? <PageFeeder /> : null}<Inbox /></>;
  const view = await mount(both(true));
  listReads = 0;
  try {
    await flush();
    await tick(POLL_MS * 2);
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    await flush();
    expect(listReads).toBe(0);
    await view.render(both(false));
    await tick(POLL_MS);
    expect(listReads).toBe(1);
  } finally {
    await view.unmount();
  }
});

test("the inbox feeder polls while any workspace has Priorities on, the active one off included; none on, it reads nothing", async () => {
  setTeams({ active: false, other: true });
  listReads = 0;
  const on = await mount(<Inbox />);
  await flush();
  await on.unmount();
  expect(listReads).toBe(1);
  setTeams({});
  listReads = 0;
  const off = await mount(<Inbox />);
  await flush();
  await off.unmount();
  expect(listReads).toBe(0);
});

test("the header's pass timing reads priorities.timing for the active workspace, never the list", async () => {
  setTeams({ active: true });
  reads.length = 0;
  const page = await mount(<Inbox />);
  try {
    expect(reads.map((r) => r.name)).toContain("priorities:timing");
    expect(reads.filter((r) => r.name === "priorities:timing").at(-1)!.args).toEqual({ workspace: `team:${TEAM_ID}` });
    expect(reads.some((r) => r.name === "priorities:list")).toBe(false);
  } finally {
    await page.unmount();
  }
});
