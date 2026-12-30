// An item's hover actions on /priorities, mounted over the store with its
// dispatch captured (harness: test-helpers/priorityControls): a task's Done,
// Drop and Low or High priority, a plan's Done and Drop, a session's Snooze,
// and Done (and High priority for the low task it stands for), who gets them, and the priority row's Clear finished. Each press must
// move the line at once (the store's own rows laid over the list) and ride the
// app's own write; a session the store does not hold is fetched in first.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityItemActions.mount.test.tsx
import { afterAll, beforeEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedCachedSession, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const { act } = (await import("react")) as any;
const { useInboxStore, placeInboxRows } = await import("../../store/inboxStore");
const { SessionDoneHost } = await import("../inbox/SessionActions");
const { plan } = await import("../../test-helpers/prioritiesList");
const { Live, MATE, NOW, TEAM_ID, VIEWER_ID, block, calls, dispatched, item, key, mount, press, row, sess, task, tick, resetPriorities } = await import("../../test-helpers/priorityControls");

const { makeFakeDb } = await import("@codecast/convex/convex/testDb");
const { collectInboxSessionsByIds } = await import("@codecast/convex/convex/conversations");

const IDLE = sess("idle01", "Polished and idle", "idle", 3);
const WORKING = sess("work01", "Still running", "working", 1);
/** An old one of the viewer's the inbox window no longer holds: the server hands its row over when asked. */
const OLD = sess("old001", "Old and idle", "idle", 48);
/** A session standing for a task off the critical path: a quiet line, never folded. */
const SIDE = sess("side01", "Working the side task", "working", 2, { task: "ct-103", task_status: "open", task_priority: "low" });

/** What the server hands over for OLD: the real query's body over a database holding it, so a fixture can never carry a field the server does not send. */
async function serve(conv: Record<string, unknown> = {}, tables: Record<string, any[]> = {}) {
  const db = makeFakeDb({
    users: [{ _id: VIEWER_ID, name: "Dana Viewer" }, { _id: MATE, name: "Sam Teammate" }],
    conversations: [{ _id: OLD.id, _creationTime: 1, session_id: "s-old", agent_type: "claude_code", status: "active", title: OLD.title, user_id: VIEWER_ID, started_at: 1, updated_at: NOW - 48 * 3_600_000, message_count: 3, ...conv }],
    ...tables,
  } as any);
  answers["conversations:getInboxSessionsByIds"] = await collectInboxSessionsByIds({ db }, VIEWER_ID as any, [OLD.id]);
}

function seed() {
  resetPriorities();
  const st = useInboxStore.getState() as any;
  st.syncTable("priorities", [
    row(1, "Ship the lifecycle", 1, [IDLE, WORKING, OLD, SIDE, task("ct-101", "Critical work", "open", "high"), task("ct-102", "Side work", "open", "low"), plan("pl-7", "The plan", 1, 3)]),
    row(2, "Sam's own priority", 1, [task("ct-201", "Sam's task", "open", "high")], { user_id: MATE, owner: "Sam Teammate", mine: false }),
  ]);
  const t = (short_id: string, priority: string) => ({ _id: `tk${short_id.replace(/\D/g, "")}`, short_id, title: short_id, status: "open", priority, updated_at: NOW - 3_600_000 });
  st.syncTable("tasks", [t("ct-101", "high"), t("ct-102", "low"), t("ct-103", "low"), t("ct-201", "high")]);
  st.syncTable("plans", [{ _id: "pl7", short_id: "pl-7", title: "The plan", status: "active", updated_at: NOW - 3_600_000 }]);
}

beforeEach(async () => {
  seed();
  // The store is shared across tests: the old session starts unheld each time.
  useInboxStore.setState((st: any) => {
    const { [OLD.id]: _s, ...sessions } = st.sessions;
    const { [OLD.id]: _c, ...conversations } = st.conversations;
    return { sessions, conversations };
  });
  await serve();
  answers["closeAdvice:stopLosses"] = [];
  await seedCachedSession(IDLE.id, IDLE.title, []);
  await seedCachedSession(WORKING.id, WORKING.title, []);
});
afterAll(() => (useInboxStore.getState() as any)._clearRuntimeBindings?.());

const line = (id: string, it: string) => block(id).querySelector(`li[data-item="${it}"]`) as HTMLElement | null;
/** Brings the pointer (here: the focus) to a line, which mounts its actions, and reads them. */
async function hover(id: string, it: string): Promise<string[]> {
  await act(async () => { line(id, it)!.querySelector<HTMLElement>("[data-item-link]")!.focus(); });
  return [...line(id, it)!.querySelectorAll("[data-item-actions] [data-row-act]")].map((b) => b.getAttribute("data-row-act")!);
}
const act_ = (id: string, it: string, a: string) => line(id, it)!.querySelector(`[data-item-actions] [data-row-act="${a}"]`) as HTMLElement;
const openIds = (id: string) => [...block(id).querySelectorAll("[data-items-open] > li[data-item]")].map((l) => l.getAttribute("data-item"));

test("each kind of line offers its own actions, mounted only once a pointer or the focus reaches it", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    // Nothing is drawn for a line nobody came to.
    expect(document.querySelector("[data-item-actions]")).toBeNull();
    expect(await hover("pri-1", "ct-101")).toEqual(["done", "drop", "low"]);
    // Off the critical path: High priority in Low priority's place.
    await press(block("pri-1").querySelector("[data-items-low-fold]")!);
    expect(await hover("pri-1", "ct-102")).toEqual(["done", "drop", "high"]);
    expect(await hover("pri-1", "pl-7")).toEqual(["done", "drop"]);
    expect(await hover("pri-1", IDLE.short_id)).toEqual(["snooze", "done"]);
    // A session standing for a low task raises that task.
    expect(await hover("pri-1", SIDE.short_id)).toEqual(["snooze", "done", "high"]);
    // A teammate's priority: its tasks are theirs to close.
    expect(await hover("pri-2", "ct-201")).toEqual([]);
  } finally { await page.unmount(); }
});

test("Done, Drop and Low priority move a task at once and write the task", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await hover("pri-1", "ct-101");
    await press(act_("pri-1", "ct-101", "low"));
    expect(openIds("pri-1")).not.toContain("ct-101");
    expect(block("pri-1").querySelector("[data-items-low-fold]")!.textContent).toContain("2 low priority");
    expect(await dispatched("updateTask")).toEqual([["ct-101", { priority: "medium" }]]);
    await press(block("pri-1").querySelector("[data-items-low-fold]")!);
    await hover("pri-1", "ct-102");
    await press(act_("pri-1", "ct-102", "drop"));
    await hover("pri-1", "ct-101");
    await press(act_("pri-1", "ct-101", "done"));
    await tick();
    expect(block("pri-1").querySelector("[data-items-done]")!.textContent).toContain("2 done");
    expect((await dispatched("updateTask")).slice(1)).toEqual([["ct-102", { status: "dropped" }], ["ct-101", { status: "done" }]]);
  } finally { await page.unmount(); }
});

test("High priority puts a low task, or the low task a session stands for, on the critical path at once and writes the task", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await press(block("pri-1").querySelector("[data-items-low-fold]")!);
    await hover("pri-1", "ct-102");
    await press(act_("pri-1", "ct-102", "high"));
    expect(openIds("pri-1")).toContain("ct-102");
    expect(block("pri-1").querySelector("[data-items-low-fold]")).toBeNull();
    await hover("pri-1", SIDE.short_id);
    await press(act_("pri-1", SIDE.short_id, "high"));
    // On the critical path now: no longer quiet, and no High priority left to press.
    expect(line("pri-1", SIDE.short_id)!.hasAttribute("data-quiet")).toBe(false);
    expect(await hover("pri-1", SIDE.short_id)).toEqual(["snooze", "done"]);
    expect(await dispatched("updateTask")).toEqual([["ct-102", { priority: "high" }], ["ct-103", { priority: "high" }]]);
  } finally { await page.unmount(); }
});

test("Done on a task with an open subtask asks first, through the app's close gateway, and writes nothing yet", async () => {
  const st = useInboxStore.getState() as any;
  st.syncTable("tasks", [...Object.values(st.tasks), { _id: "tk999", short_id: "ct-999", title: "A step", status: "open", priority: "medium", parent_id: "tk101", updated_at: NOW }]);
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await hover("pri-1", "ct-101");
    await press(act_("pri-1", "ct-101", "done"));
    expect((useInboxStore.getState() as any).taskCloseGuard).toMatchObject({ status: "done", parents: [{ shortId: "ct-101" }] });
    await tick();
    expect(calls.filter(([a]) => a === "updateTask")).toEqual([]);
    expect(openIds("pri-1")).toContain("ct-101");
  } finally {
    (useInboxStore.getState() as any).setTaskCloseGuard(null);
    await page.unmount();
  }
});

test("a plan's Done and Drop close it on the list at once", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await hover("pri-1", "pl-7");
    await press(act_("pri-1", "pl-7", "drop"));
    expect(openIds("pri-1")).not.toContain("pl-7");
    expect(await dispatched("updatePlan")).toEqual([["pl-7", { status: "abandoned" }]]);
  } finally { await page.unmount(); }
});

test("a session offers no Hide, and its Done is the inbox's own", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    expect(await hover("pri-1", WORKING.short_id)).not.toContain("hide");
    await hover("pri-1", IDLE.short_id);
    await press(act_("pri-1", IDLE.short_id, "done"));
    expect(await dispatched("killSession")).toEqual([[IDLE.id]]);
  } finally { await page.unmount(); }
});

test("Done on a session the store does not hold fetches its row first, then ends it for real", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    expect((useInboxStore.getState() as any).sessions[OLD.id]).toBeUndefined();
    await hover("pri-1", OLD.short_id);
    await press(act_("pri-1", OLD.short_id, "done"));
    expect(await dispatched("killSession")).toEqual([[OLD.id]]);
    // The write patched a real row (the hide's stamp is on it), so it reaches the server.
    expect((useInboxStore.getState() as any).sessions[OLD.id]?.inbox_dismissed_at).toBeGreaterThan(0);
    expect(openIds("pri-1")).not.toContain(OLD.short_id);
  } finally { await page.unmount(); }
});

/** Presses Done on OLD, unheld, and hands back its inbox row. */
async function finishOld() {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await hover("pri-1", OLD.short_id);
    await press(act_("pri-1", OLD.short_id, "done"));
    expect(await dispatched("killSession")).toEqual([[OLD.id]]);
    expect(openIds("pri-1")).not.toContain(OLD.short_id);
    return (useInboxStore.getState() as any).sessions[OLD.id];
  } finally { await page.unmount(); }
}

test("Done on a session held only as a conversation (a viewed one, or a bare placeholder) ends its inbox row", async () => {
  for (const meta of [{ _id: OLD.id, title: OLD.title, message_count: 3 }, { _id: OLD.id }]) {
    calls.length = 0;
    useInboxStore.setState((st: any) => { const { [OLD.id]: _, ...sessions } = st.sessions; return { sessions, conversations: { ...st.conversations, [OLD.id]: meta } }; });
    const finished = await finishOld();
    expect(finished).toMatchObject({ title: OLD.title, message_count: 3 });
    expect(finished.inbox_dismissed_at).toBeGreaterThan(0);
    expect(placeInboxRows(useInboxStore.getState() as any, { focusedId: null, now: Date.now() }).dismissed.map((r: any) => r._id)).toContain(OLD.id);
  }
});

test("Done on an unheld session with an armed loop asks first, from its row alone", async () => {
  await serve({ loop_state: { status: "armed", wakeup_at: NOW + 600_000, armed_at: NOW, event_at: NOW } });
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await hover("pri-1", OLD.short_id);
    await press(act_("pri-1", OLD.short_id, "done"));
    await tick();
    expect(document.body.textContent).toContain("Running /loops");
    expect(calls.filter(([a]) => a === "killSession")).toEqual([]);
    await press([...document.querySelectorAll("button")].find((b) => /^Keep/.test(b.textContent ?? ""))!);
  } finally { await page.unmount(); }
});

test("Done on an unheld session a teammate started keeps its row, finished, for a co-owner and for a member of the team that owns it", async () => {
  const seat = { conversation_id: OLD.id, added_by: MATE, added_at: 1 };
  for (const tables of [
    { session_owners: [{ _id: "so1", user_id: VIEWER_ID, ...seat }] },
    { session_team_owners: [{ _id: "sto1", team_id: TEAM_ID, ...seat }], team_memberships: [{ _id: "tm1", user_id: VIEWER_ID, team_id: TEAM_ID, role: "member" }] },
  ]) {
    calls.length = 0;
    useInboxStore.setState((st: any) => { const { [OLD.id]: _, ...sessions } = st.sessions; return { sessions }; });
    await serve({ user_id: MATE, ...("session_team_owners" in tables ? { team_owner_team_id: TEAM_ID, team_id: TEAM_ID } : {}) }, tables);
    expect((await finishOld())?.inbox_dismissed_at).toBeGreaterThan(0);
  }
});

test("while the fetch is unanswered Done writes nothing, and ends it once it lands", async () => {
  const answer = answers["conversations:getInboxSessionsByIds"];
  let land!: (v: unknown) => void;
  answers["conversations:getInboxSessionsByIds"] = new Promise((r) => { land = r; });
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await hover("pri-1", OLD.short_id);
    await press(act_("pri-1", OLD.short_id, "done"));
    await tick();
    expect(calls).toEqual([]);
    await act(async () => { land(answer); });
    expect(await dispatched("killSession")).toEqual([[OLD.id]]);
    expect(openIds("pri-1")).not.toContain(OLD.short_id);
  } finally { await page.unmount(); }
});

test("Done on a held session paints with its write never answered", async () => {
  (useInboxStore.getState() as any)._setDispatch((action: string, args: unknown[]) => { calls.push([action, args]); return new Promise(() => {}); });
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    await hover("pri-1", IDLE.short_id);
    await press(act_("pri-1", IDLE.short_id, "done"));
    expect(openIds("pri-1")).not.toContain(IDLE.short_id);
    expect((useInboxStore.getState() as any).sessions[IDLE.id].inbox_dismissed_at).toBeGreaterThan(0);
  } finally { await page.unmount(); }
});

test("Done on an old session that turns out to be working, or that nobody could check, asks before it ends it", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    for (const [answer, says] of [[[{ _id: OLD.id, title: OLD.title, reason: "live", queued: true }], "Unfinished turns"], [null, "May still be working"]] as const) {
      answers["closeAdvice:stopLosses"] = answer;
      await hover("pri-1", OLD.short_id);
      await press(act_("pri-1", OLD.short_id, "done"));
      await tick();
      expect(document.body.textContent).toContain(says);
      expect(calls.filter(([a]) => a === "killSession")).toEqual([]);
      await press([...document.querySelectorAll("button")].find((b) => /^Keep/.test(b.textContent ?? ""))!);
    }
  } finally { await page.unmount(); }
});

test("Clear finished names the finished sessions and ends them in one press", async () => {
  const page = await mount(<><SessionDoneHost /><Live /></>);
  try {
    const clear = block("pri-1").querySelector('[data-row-act="clear"]')!;
    expect(block("pri-2").querySelector('[data-row-act="clear"]')).toBeNull();
    await key(clear, "Enter");
    const menu = document.querySelector("[data-clear-menu]")!;
    // The idle one, never the one still running.
    expect([...menu.querySelectorAll("[data-clear-list] li")].map((l) => l.textContent).sort()).toEqual(["Old and idle", "Polished and idle"]);
    await press(item('[data-act="clear-confirm"]'));
    await tick();
    const [[closed]] = (await dispatched("killSessions")) as string[][][];
    expect([...closed].sort()).toEqual([IDLE.id, OLD.id].sort());
  } finally { await page.unmount(); }
});
