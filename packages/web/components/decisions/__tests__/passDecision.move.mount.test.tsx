// Moving a card's session from one team to another inside the pass picker: the review of what the first team keeps is
// drawn outside the picker, and its presses and its Escape leave the picker open (docs/architecture/changes.md CH14).
// Run: cd packages/web && bun test --isolate components/decisions/__tests__/passDecision.move.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";
import { changeRow } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/questions");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { act, useState } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { PassDecision } = await import("../PassDecision");

const SES = "ses1".padEnd(32, "0");
const OTHER = "k970000000000000000000000000002m";
const { moveSessionToWorkspace: realMove, teams: realTeams } = useInboxStore.getState();
afterAll(() => useInboxStore.setState({ moveSessionToWorkspace: realMove, teams: realTeams }));

const moved: unknown[][] = [];
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => {
  moved.length = 0;
  for (const k of Object.keys(answers)) delete answers[k];
  answers["codeChanges:forConversation"] = [changeRow(1, { workspace: `team:${TEAM_ID}`, title: "Say why" })];
  useInboxStore.setState({
    syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {},
    // The card is its owner's alone while its session is already a team's.
    sessionDecisions: { d1: { _id: "d1", status: "pending", conversation_id: SES, holder_key: `user:${VIEWER_ID}`, holder: { kind: "user", id: VIEWER_ID } } },
    decisionHandoffParties: { d1: { _id: "d1", team_id: null, people: [], escalate_to: [], escalate_role: null } },
    sessions: { [SES]: { _id: SES, title: "Fix the stop", user_id: VIEWER_ID, team_id: TEAM_ID, is_private: false, team_visibility: "full" } },
    teams: [{ _id: TEAM_ID, name: "Union" }, { _id: OTHER, name: "Acme" }],
    moveSessionToWorkspace: (...a: unknown[]) => { moved.push(a); },
  } as any);
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

function Harness() {
  const [open, setOpen] = useState(false);
  return <MemoryRouter><PassDecision decisionId="d1" open={open} onOpenChange={setOpen} keys={false} /></MemoryRouter>;
}
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const review = () => document.querySelector<HTMLElement>("[data-switch-review]");
const picker = () => !!button("Acme");
const click = (el: HTMLElement) => act(async () => { el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); el.click(); });
const escape = () => act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
async function leave() {
  mounted = await mountSurface(<Harness />);
  await click(button("Pass to…")!);
  await click(button("Acme")!);
  await mounted.waitFor(() => !!review(), 3_000);
  expect(describeFailures(mounted)).toBe("");
  expect(review()!.textContent).toContain("chg-1 Say why");
}

test("confirming the move leaves the picker open for the new team's people", async () => {
  await leave();
  await click(document.querySelector<HTMLElement>("[data-switch-confirm]")!);
  expect([moved, review(), picker()]).toEqual([[[SES, OTHER]], null, true]);
});

test("the first Escape closes the review, and the next one the picker", async () => {
  await leave();
  await escape();
  expect([moved, review(), picker()]).toEqual([[], null, true]);
  await escape();
  expect(picker()).toBe(false);
});
