// A session's ⋯ on the priorities list, mounted in jsdom over the store with
// the store's dispatch captured: Not this priority and Move to…, which lists
// the person's other active priorities here (flat, never this one), then
// theirs in other workspaces under each one's name. Each press paints at once
// and rides dispatch to its override (convex/dispatch.ts). A session only its
// starter may unlink offers Not this priority alone.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritySessionMenu.mount.test.tsx
import { afterAll, beforeEach, expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer, VIEWER_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { PrioritiesView } = await import("./PrioritiesPage");
const { usePriorities } = await import("../../hooks/usePriorities");
const { days, mount, row, sess, task } = await import("../../test-helpers/prioritiesList");

const FEED = sess("feed01", "Eval feed redesign", "dormant", 1);
/** A session that stands for a task: moved, it leaves the task behind. */
const STANDS = sess("stand1", "Work the eval requests", "working", 0, { task: "ct-101", task_status: "in_progress", task_priority: "high" });
const withSessions = (items: any[]) => ({ sessions: items.filter((i) => i.kind === "session").map((i) => ({ short_id: i.short_id, title: i.title })), session_count: items.filter((i) => i.kind === "session").length });
const p1Items = [FEED, STANDS, task("ct-102", "Change request flow design", "open", "high")];
const rows = () => [
  row(1, "Cam's eval requests flow", 1, p1Items, withSessions(p1Items)),
  row(2, "One simple ship flow", 2, [task("ct-201", "Auto-deploy from main", "open", "high")]),
  row(3, "Cut eval spend", 3, [task("ct-301", "Deploy drops the eval job", "open", "high")]),
  row(4, "Sam's own priority", 1, [sess("samses", "Sam's session", "dormant", 1, { mine: false, started_by_viewer: false })], {
    user_id: fixtureId("teammate"), owner: "Sam Teammate", mine: false,
  }),
  row(5, "An old set-aside one", null, [task("ct-501", "Old", "open")], { status: "set_aside" }),
];

let calls: Array<[string, unknown[]]> = [];
beforeEach(() => {
  calls = [];
  // The stub dispatch never settles a write's locks (lib/dispatchBinding does), so each test starts with none.
  useInboxStore.setState({ pending: {} } as any);
  const st = useInboxStore.getState() as any;
  st._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args]); return null; });
  st.syncTable("priorities", rows());
});
afterAll(() => (useInboxStore.getState() as any)._clearRuntimeBindings?.());

/** The list as /priorities draws it, read from the store so each paint shows. */
function Live() {
  const live = usePriorities();
  return <PrioritiesView rows={live} history={{ days, lanes: [] } as any} layout="wide" />;
}

const stored = (id: string) => (Object.values(useInboxStore.getState().priorities) as any[]).find((r) => r.short_id === id);
const block = (id: string) => document.querySelector(`li[data-priority="${id}"]`) as HTMLElement;
const itemLine = (id: string, item: string) => block(id).querySelector(`li[data-item="${item}"]`) as HTMLElement;
const sessionMenu = (id: string, item: string) => itemLine(id, item)?.querySelector(`[data-session-menu="${item}"]`) as HTMLElement | null;
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true })); });
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const item = (sel: string) => document.querySelector(`[role="menuitem"]${sel}`) as HTMLElement;
async function choose(trigger: Element, sel: string) {
  await key(trigger, "Enter");
  const it = item(sel);
  expect(it).not.toBeNull();
  await press(it);
  await tick();
}
async function openSub(trigger: Element, sub: string) {
  await key(trigger, "Enter");
  await press(item(sub));
  await tick();
}
const dispatched = async (name: string) => {
  for (let i = 0; i < 50 && !calls.some(([a]) => a === name); i++) await tick();
  return calls.filter(([a]) => a === name).map(([, args]) => args);
};
const moveTargets = () => [...document.querySelectorAll("[data-move-session-to]")].map((n) => n.getAttribute("data-move-session-to"));
const itemsOf = (id: string) => (stored(id).items as any[]).map((i) => `${i.kind}:${i.short_id}`);

test("Move to… lists the person's other active priorities flat, never this one; choosing one moves the session there", async () => {
  const page = await mount(<Live />);
  try {
    await openSub(sessionMenu("pri-1", FEED.short_id)!, '[data-act="move-session"]');
    // A teammate's own session on their priority has no ⋯ for the viewer.
    expect(itemLine("pri-4", "jx7sams")).not.toBeNull();
    expect(sessionMenu("pri-4", "jx7sams")).toBeNull();
    // Only the owner's own active priorities in this workspace, by rank: not this one, not a teammate's, not one set aside.
    expect(moveTargets()).toEqual(["pri-2", "pri-3"]);
    const list = document.querySelector('[data-sub-list="move-session"]')!;
    expect(list.className).toContain("max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))]");
    expect(list.querySelector('[data-move-session-to="pri-2"] span:last-child')!.className).toContain("whitespace-normal");
    await press(item('[data-move-session-to="pri-3"]'));
    await tick();
    expect(await dispatched("movePrioritySession")).toEqual([[FEED.short_id, "pri-1", "pri-3"]]);
    // Painted at once: off pri-1's items and sessions, first on pri-3's, set by the person.
    expect(itemsOf("pri-1")).not.toContain(`session:${FEED.short_id}`);
    expect(stored("pri-1").sessions.map((s: any) => s.short_id)).toEqual([STANDS.short_id]);
    expect(stored("pri-3").items[0]).toMatchObject({ kind: "session", short_id: FEED.short_id, set_by_person: true });
    expect(stored("pri-3").sessions[0]).toMatchObject({ short_id: FEED.short_id, set_by_person: true });
    await page.waitFor(() => !!itemLine("pri-3", FEED.short_id) && !itemLine("pri-1", FEED.short_id));
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a session that stands for a task moves alone: the task stays behind on its priority as a task item", async () => {
  const page = await mount(<Live />);
  try {
    // It stands for ct-101 (its line no longer names the task; the item carries it).
    expect(stored("pri-1").items.find((i: any) => i.short_id === STANDS.short_id).task).toBe("ct-101");
    expect(itemLine("pri-1", STANDS.short_id).querySelector("[data-stands-for]")).toBeNull();
    expect(itemLine("pri-1", "ct-101")).toBeNull();
    await openSub(sessionMenu("pri-1", STANDS.short_id)!, '[data-act="move-session"]');
    await press(item('[data-move-session-to="pri-2"]'));
    await tick();
    expect(await dispatched("movePrioritySession")).toEqual([[STANDS.short_id, "pri-1", "pri-2"]]);
    expect(itemsOf("pri-1")).toEqual(expect.arrayContaining(["task:ct-101"]));
    // The task left behind has an age to show: when it was made (else the session's last activity).
    expect(typeof stored("pri-1").items.find((i: any) => i.short_id === "ct-101").created_at).toBe("number");
    await page.waitFor(() => !!itemLine("pri-1", "ct-101"));
    expect(itemLine("pri-1", "ct-101").querySelector("[data-item-meta]")!.textContent).toMatch(/^(\d+[mhd]|now)$/);
    expect(itemsOf("pri-1")).not.toContain(`session:${STANDS.short_id}`);
    const moved = stored("pri-2").items.find((i: any) => i.short_id === STANDS.short_id);
    expect(moved.task).toBeUndefined();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Not this priority takes the session off the priority and rides its override", async () => {
  const page = await mount(<Live />);
  try {
    await choose(sessionMenu("pri-1", FEED.short_id)!, '[data-act="not-priority"]');
    expect(itemsOf("pri-1")).not.toContain(`session:${FEED.short_id}`);
    expect(stored("pri-1").sessions.map((s: any) => s.short_id)).toEqual([STANDS.short_id]);
    expect(stored("pri-1").session_count).toBe(1);
    expect(await dispatched("prioritySessionNotThis")).toEqual([[FEED.short_id, "pri-1"]]);
    await page.waitFor(() => !itemLine("pri-1", FEED.short_id));
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a session the viewer started on a teammate's priority: its ⋯ offers Not this priority, never Move to…", async () => {
  const mine = sess("helpme", "My session on Sam's", "working", 0, { started_by_viewer: true, mine: true });
  useInboxStore.getState().syncTable("priorities", [...rows().slice(0, 3), row(4, "Sam's own priority", 1, [mine], { user_id: fixtureId("teammate"), owner: "Sam Teammate", mine: false })] as any);
  const page = await mount(<Live />);
  try {
    const trigger = sessionMenu("pri-4", mine.short_id)!;
    expect(trigger).not.toBeNull();
    await key(trigger, "Enter");
    expect(item('[data-act="not-priority"]')).not.toBeNull();
    expect(item('[data-act="move-session"]')).toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("Move to… lists the person's priorities in their other workspaces under each one's name, and moves there", async () => {
  const PERSONAL = row(7, "Wardrobe", 1, [task("ct-701", "Shop", "open", "high")], { workspace: `user:${VIEWER_ID}` });
  useInboxStore.getState().syncTable("priorities", [...rows(), PERSONAL] as any);
  const page = await mount(<Live />);
  try {
    await openSub(sessionMenu("pri-1", FEED.short_id)!, '[data-act="move-session"]');
    const group = document.querySelector(`[data-move-workspace="user:${VIEWER_ID}"]`)!;
    expect(group.textContent).toContain("your personal workspace");
    expect([...group.querySelectorAll("[data-move-session-to]")].map((n) => n.getAttribute("data-move-session-to"))).toEqual(["pri-7"]);
    // This workspace's own come first, outside any group.
    expect(moveTargets()).toEqual(["pri-2", "pri-3", "pri-7"]);
    await press(item('[data-move-session-to="pri-7"]'));
    await tick();
    expect((await dispatched("movePrioritySession")).at(-1)).toEqual([FEED.short_id, "pri-1", "pri-7"]);
  } finally {
    await page.unmount();
  }
}, 60_000);
