// Hiding a session from its team (docs/architecture/changes.md CH14, rule 14): the review lists the team's changes it
// made, which stay with the team. A session with none is hidden at once, and one whose changes were never read asks.
// Run: cd packages/web && bun test --isolate components/__tests__/hideFromTeam.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";
import { changeRow } from "../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/conversation/x");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { HideFromTeamReview } = await import("../HideFromTeamReview");

const SES = "ses1".padEnd(32, "0");
const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const { setPrivacy: realSet, moveSessionToWorkspace: realMove } = useInboxStore.getState();
afterAll(() => set({ setPrivacy: realSet, moveSessionToWorkspace: realMove }));

const hidden: unknown[][] = [];
let closed = 0;
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => {
  hidden.length = 0; closed = 0;
  for (const k of Object.keys(answers)) delete answers[k];
  set({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, sessions: { [SES]: { _id: SES, title: "Fix the stop" } }, setPrivacy: (...a: unknown[]) => { hidden.push(a); }, moveSessionToWorkspace: (...a: unknown[]) => { hidden.push(["move", ...a]); } });
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });
const show = async (until: () => boolean, over: Partial<Parameters<typeof HideFromTeamReview>[0]> = {}) => {
  mounted = await mountSurface(<MemoryRouter><HideFromTeamReview conversationId={SES} onClose={() => { closed++; }} {...over} /></MemoryRouter>);
  await mounted.waitFor(until, 3_000);
  expect(describeFailures(mounted)).toBe("");
};
const review = () => q("[data-switch-review]");
const press = (sel: string) => act(async () => { q(sel)!.click(); });

test("the team's changes it made are listed, a personal one is not, and only the review's button hides", async () => {
  answers["codeChanges:forConversation"] = [changeRow(1, { workspace: `team:${TEAM_ID}`, title: "Say why" }), changeRow(2, { workspace: `user:${VIEWER_ID}`, title: "Mine alone" })];
  await show(() => !!review());
  expect(review()!.textContent).toContain("1 change, with the team");
  expect(review()!.textContent).toContain("chg-1 Say why");
  expect(review()!.textContent).not.toContain("Mine alone");
  await press("[data-switch-cancel]");
  expect([hidden, closed]).toEqual([[], 1]);
  await press("[data-switch-confirm]");
  expect([hidden, closed]).toEqual([[[SES, true]], 2]);
});

test("a session with no change of the team's is hidden at once", async () => {
  answers["codeChanges:forConversation"] = [];
  await show(() => closed > 0);
  expect([hidden, closed, review()]).toEqual([[[SES, true]], 1, null]);
});

for (const why of ["still being read", "refused"]) test(`changes nobody could read do not hide it unasked: ${why}`, async () => {
  if (why === "still being read") answers["codeChanges:forConversation"] = undefined;
  await show(() => !!review());
  expect(review()!.textContent).toContain("Its changes, not read yet");
  expect(hidden).toEqual([]);
});

test("a move to another workspace names it, and lists only what the team it leaves keeps", async () => {
  const other = "team2".padEnd(32, "0");
  answers["codeChanges:forConversation"] = [changeRow(1, { workspace: `team:${TEAM_ID}`, title: "Say why" }), changeRow(2, { workspace: `team:${other}`, title: "Already there" })];
  await show(() => !!review(), { move: { teamId: other, name: "Acme" } });
  expect(review()!.dataset.switchReview).toBe("Move to Acme");
  expect(review()!.textContent).toContain("chg-1 Say why");
  expect(review()!.textContent).not.toContain("Already there");
  expect(hidden).toEqual([]);
  await press("[data-switch-confirm]");
  expect([hidden, closed]).toEqual([[["move", SES, other]], 1]);
});

test("a session with none moves at once, and a press that writes more than the hide writes its own", async () => {
  answers["codeChanges:forConversation"] = [];
  await show(() => closed > 0, { move: { teamId: null, name: "Personal" } });
  expect(hidden).toEqual([["move", SES, null]]);
  await mounted!.unmount();
  hidden.length = 0; closed = 0;
  await show(() => closed > 0, { act: () => { hidden.push(["agent"]); } });
  expect(hidden).toEqual([["agent"]]);
});
