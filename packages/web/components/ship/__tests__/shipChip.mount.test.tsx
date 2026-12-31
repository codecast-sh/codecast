// The word a session's ship chip says (docs/architecture/changes.md CH2, CH13): the change's own word and tone on the
// inbox card, whoever runs it, and the session's words where no change is on record. And in the session header, the
// change another session ships with this one's edits in it.
// Run: cd packages/web && bun test --isolate components/ship/__tests__/shipChip.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";
import { changeAnswer, changeRow, CHANGE_NOW, checkingRun } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/inbox");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { SessionShipChip } = await import("../SessionShipChip");
const { withShipNows } = await import("../../../lib/ship/shipNow");
const { sessionShips } = await import("../../../lib/ship/sessionShip");
const { useSessionChangeChip } = await import("../../../hooks/useSessionChangeChip");

const WS = `team:${TEAM_ID}`;
const SHA = "a".repeat(40);
const change = changeRow(1, { workspace: WS });
const run = (over: Record<string, unknown> = {}) => ({ ...checkingRun("r1"), workspace: WS, takes_change: true, spawner_conversation_id: "mine", change_id: change._id, change_short_id: "chg-1", change_title: "Change 1", ...over });
/** The chip a session's card draws, from the rows the inbox feeds hold. */
const nowOf = (r: ReturnType<typeof run>, rows: Record<string, unknown> = {}, session = "mine") => {
  const all = { workflowRuns: { [r._id]: r }, codeChanges: { [change._id]: change }, deployReach: {}, sessionDecisions: {}, ...rows } as any;
  return withShipNows(sessionShips(Object.values(all.workflowRuns), [], all.deployReach), all, VIEWER_ID).get(session);
};
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  set({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {} });
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

test("the chip says the change's word in its tone, before its record is held too", () => {
  const reviewing = run({ current_node_id: "review", node_statuses: [{ node_id: "review", status: "running", started_at: CHANGE_NOW }] });
  expect(nowOf(reviewing)!.now!.tone).toBe("yellow");
  expect(nowOf(reviewing, { codeChanges: {} })!.now).toEqual(nowOf(reviewing)!.now!);
  // Something a person answers is blue.
  const asked = run({ status: "paused", current_node_id: "decide", gate_decision_id: "d1", gate_prompt: "Ship?" });
  expect(nowOf(asked, { sessionDecisions: { d1: { _id: "d1", status: "pending", asked_user_ids: [VIEWER_ID], question: "Ship?" } } })!.now!.tone).toBe("blue");
  // With the session that wrote it is orange; stopped is red.
  expect(nowOf(run({ current_node_id: "brief", waiting_on_session: { node_id: "brief", since: 1 }, node_statuses: [{ node_id: "brief", status: "running", started_at: CHANGE_NOW }] }))!.now!.tone).toBe("orange");
  expect(nowOf(run({ status: "failed", fail_reason: "Stopped: CI failed", current_node_id: "ci" }))!.now!.tone).toBe("red");
});

test("work with no change on record keeps the session's own words", async () => {
  const ship = nowOf(run({ change_id: undefined, change_short_id: undefined }))!;
  expect(ship.now).toBeUndefined();
  mounted = await mountSurface(<MemoryRouter><SessionShipChip ship={ship} /></MemoryRouter>);
  expect(mounted.text()).toBe(ship.words);
});

test("the chip draws the change's word and opens it", async () => {
  const ship = nowOf(run({ status: "completed", merge: { sha: SHA, at: CHANGE_NOW } }), { codeChanges: { [change._id]: { ...change, landed_sha: SHA, landed_at: CHANGE_NOW } } })!;
  mounted = await mountSurface(<MemoryRouter><SessionShipChip ship={ship} /></MemoryRouter>);
  const link = document.querySelector("a.ssc")!;
  expect(link.getAttribute("href")).toBe("/changes/chg-1");
  expect(link.getAttribute("data-tone")).toBe(ship.now!.tone);
  expect(link.textContent).toBe(ship.now!.word);
});

test("a session whose edits another session ships says the same word, unless a run of its own is going", () => {
  const writers = { codeChangeDetails: { [change._id]: { writer: null, writers: [{ conversation_id: "other" }, { private: true }] } } };
  expect(nowOf(run(), writers, "other")).toMatchObject({ change: "chg-1", now: nowOf(run())!.now! });
  const own = { ...run(), _id: "r2", change_id: "c2", change_short_id: "chg-2", spawner_conversation_id: "other" };
  expect(nowOf(run(), { ...writers, workflowRuns: { r1: run(), r2: own } }, "other")!.change).toBe("chg-2");
});

const MINE = "mine".padEnd(32, "0");
function Header({ run: own, open }: { run: any; open?: boolean }) {
  const { chip, elsewhere } = useSessionChangeChip(MINE, own, open);
  return <p>{`${elsewhere ?? "none"} ${chip ? chip.tone : "-"}`}</p>;
}
test("the session header names the change on its way elsewhere, once a run is taking it out", async () => {
  const answer = (runs: unknown[]) => { answers["codeChanges:forConversation"] = [change]; answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, runs: runs as any }); };
  // The window's own list holds it, which is what has the header ask whose edits are in it.
  set({ codeChanges: { [change._id]: change } });
  answer([checkingRun("r9")]);
  mounted = await mountSurface(<MemoryRouter><Header run={null} /></MemoryRouter>);
  await mounted.waitFor(() => /chg-1/.test(mounted!.text()), 3_000);
  expect(mounted.text()).toBe("chg-1 yellow");
  await mounted.unmount();
  // Nobody is shipping it: the button stays Ship.
  set({ codeChanges: { [change._id]: change }, codeChangeDetails: {} });
  answer([]);
  mounted = await mountSurface(<MemoryRouter><Header run={null} /></MemoryRouter>);
  await mounted.waitFor(() => Object.keys((useInboxStore.getState() as any).codeChangeDetails).length > 0, 3_000);
  expect(mounted.text()).toBe("none -");
});

test("a closed header reads no session's changes where its workspace has none open, and an open panel reads them", async () => {
  let reads = 0;
  answers["codeChanges:forConversation"] = () => { reads++; return []; };
  const read = async (open: boolean, held: Record<string, unknown> = {}) => {
    reads = 0;
    set({ codeChanges: held, sessions: { [MINE]: { _id: MINE, team_id: TEAM_ID } } });
    mounted = await mountSurface(<MemoryRouter><Header run={null} open={open} /></MemoryRouter>);
    await mounted.unmount();
    mounted = null;
    return reads > 0;
  };
  expect(await read(false)).toBe(false);
  expect(await read(true)).toBe(true);
  expect(await read(false, { [change._id]: { ...change, landed_at: CHANGE_NOW } })).toBe(false);
  expect(await read(false, { [change._id]: change })).toBe(true);
  set({ sessions: {} });
});
