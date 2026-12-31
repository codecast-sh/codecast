// Shipping a checkout's finished work names each session's change (docs/architecture/changes.md CH10, rule 13): one
// click where a session has one change open, a pick where it has several, and every name in the confirm of Ship all.
// Run: cd packages/web && bun test --isolate components/line/pipeline/__tests__/CheckoutShip.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../../../test-helpers/missingBackend";
import { CHANGE_NOW, changeAnswer, changeRow } from "../../../../test-helpers/codeChanges";
import type { Shipping, ShippingChanges } from "../CheckoutShip";

const { mountSurface } = installDom("https://app.test/line");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../../store/inboxStore");
const { appPool } = await import("../../../../lib/line/flowPool");
const { PIPELINE_FIXTURES } = await import("../../../../lib/line/__tests__/pipelines.fixture.generated");
const { CheckoutShip } = await import("../CheckoutShip");
const { CheckoutsSection } = await import("../CheckoutsSection");

const WS = `team:${TEAM_ID}`;
const [ONE, TWO, NONE] = ["ses1", "ses2", "ses3"].map((id) => id.padEnd(32, "0")) as [string, string, string];
const flow = appPool().find((f) => f.slug === "change")!;
const pipeline = PIPELINE_FIXTURES.find((p) => p.repository === "example-org/example-app")! as any;
const repository = pipeline.repository.toLowerCase();

const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const press = (sel: string) => act(async () => { q(sel)!.click(); });
const ships = () => q('[data-switch-row="Ships"]')?.textContent ?? "";
const goes = () => q("[data-switch-confirm]") as HTMLButtonElement;
const of = (title: string) => ({ workspace: WS, title, repository });

/** Session one has one change open, two has two, and three has none. */
const open: Record<string, ReturnType<typeof changeRow>[]> = { [ONE]: [changeRow(1, of("Stop reasons"))], [TWO]: [changeRow(2, of("Landing hero")), changeRow(3, of("Landing footer"))], [NONE]: [] };
const whole = [changeAnswer(1, of("Stop reasons")), changeAnswer(2, of("Landing hero")), changeAnswer(3, of("Landing footer"))];
const session = (id: string, title: string) => ({ key: id, conversationId: id, title, state: "finished" as const, lastActivity: CHANGE_NOW, paths: ["a.ts"], more: 0, canShip: true });
const [one, two, none] = [session(ONE, "Fix the stop"), session(TWO, "Landing copy"), session(NONE, "Tidy")];

const real = useInboxStore.getState();
let said: Array<[string, string]> = [];
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => {
  said = [];
  for (const k of Object.keys(answers)) delete answers[k];
  answers["codeChanges:forConversation"] = ({ conversation_id }: { conversation_id: string }) => open[conversation_id];
  answers["codeChanges:get"] = ({ ref }: { ref: string }) => whole.find((c) => c._id === ref || c.short_id === ref) ?? null;
  useInboxStore.setState({
    syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {}, conversations: {}, checkouts: {},
    sessions: Object.fromEntries([one, two, none].map((s) => [s.conversationId, { _id: s.conversationId, title: s.title, status: "active", updated_at: CHANGE_NOW, message_count: 1, git_remote_url: `git@github.com:${repository}.git` }])),
    sendMessage: (id: string, words: string) => { said.push([id, words]); },
  } as any);
});
afterEach(async () => { await mounted?.unmount(); mounted = null; useInboxStore.setState({ sendMessage: real.sendMessage }); });

const mount = async (el: React.ReactNode, settled: () => boolean) => {
  mounted = await mountSurface(<MemoryRouter>{el}</MemoryRouter>);
  await mounted.waitFor(settled, 3_000);
  expect(describeFailures(mounted)).toBe("");
};
type Went = { changes: Array<[string, string | null]>; reviewed: boolean };
async function off(sessions: Shipping["sessions"], confirm: boolean, settled: (went: Went[]) => boolean) {
  const went: Went[] = [];
  const onSend = (changes: ShippingChanges, reviewed: boolean) => { went.push({ changes: [...changes].map(([id, c]) => [id, c?.short_id ?? null]), reviewed }); };
  await mount(<CheckoutShip flow={flow} shipping={{ label: "finished work", sessions, from: null, confirm }} labelOf={() => undefined} onClose={() => {}} onSend={onSend} />, () => settled(went));
  return went;
}

test("one click names the session's one change, asks once and draws nothing", async () => {
  const went = await off([one], false, (w) => w.length > 0);
  expect(went).toEqual([{ changes: [[ONE, "chg-1"]], reviewed: false }]);
  expect(q("[data-switch-review]")).toBeNull();
});

test("a session with nothing open ships without a name, so its run makes the change", async () => {
  expect(await off([none], false, (w) => w.length > 0)).toEqual([{ changes: [[NONE, null]], reviewed: false }]);
});

test("one with several brings the review up and ships nothing until one is picked", async () => {
  const went = await off([two], false, () => !!q("[data-checkout-ship-pick]"));
  expect(went).toEqual([]);
  expect(goes().disabled).toBe(true);
  expect(goes().textContent).toContain("Pick a change");
  await press('[data-ship-change="chg-3"] input');
  expect(ships()).toContain("chg-3 Landing footer");
  await press("[data-switch-confirm]");
  expect(went).toEqual([{ changes: [[TWO, "chg-3"]], reviewed: true }]);
});

test("several sessions are listed with the change each ships, and the one with a choice is asked about by name", async () => {
  const went = await off([one, two, none], true, () => ships().includes("chg-1") && !!q("[data-checkout-ship-pick]"));
  expect(ships()).toContain("Fix the stop: chg-1 Stop reasons");
  expect(ships()).toContain("Landing copy: pick a change");
  expect(ships()).toContain("Tidy: a new change");
  expect(document.querySelectorAll("[data-checkout-ship-pick]")).toHaveLength(1);
  expect(q("[data-checkout-ship-pick]")!.textContent).toContain("Landing copy");
  expect(goes().disabled).toBe(true);
  await press('[data-ship-change="chg-2"] input');
  expect(goes().disabled).toBe(false);
  await press("[data-switch-confirm]");
  expect(went[0]!.changes).toEqual([[ONE, "chg-1"], [TWO, "chg-2"], [NONE, null]]);
});

test("Ship all sends every session its own change, each once", async () => {
  const uncommitted = { total: 2, unattributed: [], unattributed_more: 0, sessions: [one, two].map((s) => ({ conversation_id: s.conversationId, session_id: s.key, client: "claude", state: "finished", last_activity: CHANGE_NOW, paths: ["a.ts"], more: 0 })) };
  const row = { _id: "ck1", workspace: WS, repository, device_id: "mac", device_label: "Mac", path: "/src/example-app", branch: "main", upstream: "origin/main", head_sha: "a", ahead: 0, behind: 0, fetched_at: Date.now(), reported_at: Date.now(), uncommitted, level: { state: "level", levelled_at: Date.now() } };
  answers["checkouts:forTeam"] = [row];
  useInboxStore.setState({ checkouts: { ck1: row } } as any);
  await mount(<CheckoutsSection pipeline={pipeline} teamId={TEAM_ID} />, () => !!q("[data-checkout-ship-all]"));
  await press("[data-checkout-ship-all]");
  await mounted!.waitFor(() => !!q("[data-checkout-ship-pick]") && ships().includes("chg-1"), 3_000);
  expect(said).toEqual([]);
  await press('[data-ship-change="chg-2"] input');
  await press("[data-switch-confirm]");
  expect(said.map(([id, words]) => [id, words.match(/--change (\S+)/)?.[1]])).toEqual([[ONE, "chg-1"], [TWO, "chg-2"]]);
  expect(q("[data-switch-review]")).toBeNull();
});
