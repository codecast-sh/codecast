// /priorities while the viewer's own enabled mod publishes workspace handicaps
// (store/priorityOrder publishedHandicaps, fed from the store's mods and
// modState): every rank's mark shows its workspace's "+N", the Rank sort
// across workspaces (Group by None) orders by rank + handicap, a workspace's
// own order never moves, and turning the mod off reads as it always did.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityHandicaps.mount.test.tsx
import { expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { useInboxStore } = await import("../../store/inboxStore");
const { PRIORITY_HANDICAPS_KEY } = await import("../../store/priorityOrder");
const { mount, order, row, task, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;

const OTHER_TEAM = "team-aardvark";
useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: true } },
  { _id: OTHER_TEAM, name: "Aardvark", role: "member", features: { priorities: true } },
] as any);

const TEAM = `team:${TEAM_ID}`;
const AARD = `team:${OTHER_TEAM}`;
const PERSONAL = `user:${VIEWER_ID}`;
const mate = { mine: false, user_id: "user-sam", owner: "Sam Teammate", owner_image: null, person_pos: null, ai_rank: null, rank_source: null };

// The viewer: two in the active team, one in Aardvark, one personal; Sam's #1 in the active team, so Group by is on the page.
const ROWS = [
  row(1, "Ship the redesign", 1, [task("ct-11", "Land it", "open", "high")]),
  row(2, "Cut eval spend", 2, [task("ct-21", "Drop the job", "open", "high")]),
  row(3, "Union launch", 1, [task("ct-31", "Pick a date", "open", "high")], { workspace: AARD }),
  row(4, "Wardrobe", 1, [task("ct-41", "Shop", "open", "high")], { workspace: PERSONAL }),
  row(5, "Sharded engine", 1, [task("ct-51", "Soak", "open", "high")], mate),
];

const setGroupBy = (group_by: string) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: { filters: { people: [] }, group_by } } } }));
/** The balancer's mod, on or off, publishing Personal +3 and the active team +1. */
const publish = (enabled: boolean) => act(async () => {
  const s = useInboxStore.getState();
  s.syncTable("mods", [{ _id: "mod-balancer", name: "balancer-handicaps", user_id: VIEWER_ID, enabled }] as any);
  s.syncTable("modState", [{ _id: "ms-1", mod_id: "mod-balancer", user_id: VIEWER_ID, key: PRIORITY_HANDICAPS_KEY, value: { [PERSONAL]: 3, [TEAM]: 1 }, updated_at: 1 }] as any);
  // The store notifies its subscribers after the write, not inside it.
  await new Promise((r) => setTimeout(r, 50));
});
const marks = (c: HTMLElement) => Object.fromEntries([...c.querySelectorAll("li[data-priority]")].flatMap((li) => {
  const m = li.querySelector("[data-priority-handicap]");
  return m ? [[li.getAttribute("data-priority"), m.textContent]] : [];
}));

test("Group by None: the Rank sort interleaves by rank + handicap and marks each rank's +N; the mod off, it reads as before", async () => {
  setGroupBy("none");
  await publish(false);
  const page = await mount(view({ rows: ROWS }));
  const c = page.container;
  try {
    expect(describeFailures(page)).toBe("");
    const before = order(c);
    expect(marks(c)).toEqual({});
    await publish(true);
    // Weighted: Aardvark's #1 1, the team's #1s 2 (the viewer's first), the team's #2 3, Personal's #1 4.
    expect(order(c)).toEqual(["pri-3", "pri-1", "pri-5", "pri-2", "pri-4"]);
    expect(marks(c)).toEqual({ "pri-1": "+1", "pri-2": "+1", "pri-5": "+1", "pri-4": "+3" });
    await publish(false);
    expect(order(c)).toEqual(before);
    expect(marks(c)).toEqual({});
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a section per workspace: each keeps its order, and its ranks carry the +N", async () => {
  setGroupBy("workspace_person");
  await publish(false);
  const page = await mount(view({ rows: ROWS }));
  const c = page.container;
  try {
    const before = order(c);
    await publish(true);
    expect(order(c)).toEqual(before);
    expect(marks(c)).toEqual({ "pri-1": "+1", "pri-2": "+1", "pri-5": "+1", "pri-4": "+3" });
  } finally {
    await page.unmount();
  }
}, 60_000);
