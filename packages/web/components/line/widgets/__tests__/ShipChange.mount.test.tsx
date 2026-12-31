// Which change a Ship press names (docs/architecture/changes.md CH10, rule 13): a session's one open change without
// asking, a pick where it has several, and none where nothing is open. One a run is taking out, one that ended and one
// of another repository are never offered. A refusal is said in the server's words, its change a press away.
// Run: cd packages/web && bun test --isolate components/line/widgets/__tests__/ShipChange.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../../../test-helpers/missingBackend";
import { CHANGE_NOW, changeAnswer, checkingRun } from "../../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/conversation/x");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../../store/inboxStore");
const { useShipChoice } = await import("../../../../hooks/useShipChoice");
const { ChangeReads } = await import("../../../changes/ChangeReads");
const { ShipChangePick, ShipRefused } = await import("../ShipChange");

const WS = `team:${TEAM_ID}`;
const SES = "ses1".padEnd(32, "0");
const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const offered = () => [...document.querySelectorAll<HTMLElement>("[data-ship-change]")].map((el) => el.dataset.shipChange);

type Detail = ReturnType<typeof changeAnswer>;
const change = (n: number, over: Partial<Detail> = {}) => changeAnswer(n, { workspace: WS, ...over });
/** What the server holds of the session's changes: each one's record in the session's list, and its whole self in its own read. */
function serve(...changes: Detail[]) {
  const byRef = new Map(changes.flatMap((c) => [[c._id, c], [c.short_id, c]] as const));
  answers["codeChanges:forConversation"] = changes.map(({ _id, short_id, user_id, workspace, title, title_source, source, repository, branch, started_at, created_at, updated_at, landed_at, closed_at }) => ({ _id, short_id, user_id, workspace, title, title_source, source, repository, branch, started_at, created_at, updated_at, landed_at, closed_at }));
  answers["codeChanges:get"] = ({ ref }: { ref: string }) => byRef.get(ref) ?? null;
}

let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  set({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {}, conversations: {}, sessions: { [SES]: { _id: SES, title: "Fix the stop", status: "active", updated_at: CHANGE_NOW, message_count: 1, git_remote_url: "git@github.com:acme/app.git" } } });
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

function Choice() {
  const choice = useShipChoice(SES, true);
  return <><ChangeReads ids={choice.reads} /><p data-choice>{`${choice.change?.short_id ?? "none"} ${choice.waits ?? "ready"}`}</p><ShipChangePick choice={choice} /></>;
}
const said = () => q("[data-choice]")!.textContent!;
const show = async (settled: string) => {
  mounted = await mountSurface(<MemoryRouter><Choice /></MemoryRouter>);
  await mounted.waitFor(() => said() === settled, 3_000);
  expect(describeFailures(mounted)).toBe("");
  expect(said()).toBe(settled);
};

test("one open change is named without asking", async () => {
  serve(change(1));
  await show("chg-1 ready");
  expect(q("[data-ship-changes]")).toBeNull();
});

test("several wait for a pick, none picked for the person", async () => {
  serve(change(1, { branch: "say-why" }), change(2, { title: "Another" }));
  await show("none pick");
  expect(offered()).toEqual(["chg-2", "chg-1"]);
  expect(q('[data-ship-change="chg-1"]')!.textContent).toContain("chg-1 · say-why");
  await act(async () => { q('[data-ship-change="chg-1"] input')!.click(); });
  expect(said()).toBe("chg-1 ready");
});

test("one a run is taking out, one that ended and one of another repository are not offered", async () => {
  serve(change(1), change(2, { runs: [checkingRun("r2")] }), change(3, { landed_at: CHANGE_NOW }), change(4, { closed_at: CHANGE_NOW }), change(5, { repository: "acme/other" }));
  await show("chg-1 ready");
  expect(offered()).toEqual([]);
});

test("with nothing open the press names none", async () => {
  serve();
  await show("none ready");
});

test("a press waits for the session's changes only where there may be one", async () => {
  answers["codeChanges:forConversation"] = undefined; // asked, and not answered yet
  await show("none ready");
  await mounted!.unmount();
  const { task, owner, writer, writers, runs, notes, ...row } = change(1);
  set({ codeChanges: { [row._id]: row } });
  await show("none reading");
});

test("a refusal is said in the server's words, and the change it named is a press away", async () => {
  mounted = await mountSurface(<MemoryRouter><ShipRefused refusal={{ why: "chg-2 was dropped", change: "chg-2" }} /></MemoryRouter>);
  expect(q("[data-ship-refused]")!.textContent).toBe("chg-2 was dropped Open chg-2");
  expect(q("[data-ship-refused] a")!.getAttribute("href")).toBe("/changes/chg-2");
});
