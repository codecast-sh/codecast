// Every sharing choice that makes sessions private lists the changes the team keeps (docs/architecture/changes.md CH14,
// rule 14): sessions kept private one by one, a repository no longer shared, and a team lowered to Hidden.
// Run: cd packages/web && bun test --isolate components/settings/ChangesStay.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";
import { changeRow } from "../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/settings/sync");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { HideAllReview, RepositoryChangesStay, SessionsChangesStay } = await import("./ChangesStay");
const { UnsyncDialog } = await import("./UnsyncDialog");
const { SharePanel } = await import("./SharePanel");
type PanelProps = Parameters<typeof SharePanel>[0];

const WS = `team:${TEAM_ID}`;
const [ONE, TWO] = ["ses1".padEnd(32, "0"), "ses2".padEnd(32, "0")];
const { currentUser: realUser } = useInboxStore.getState();
afterAll(() => useInboxStore.setState({ currentUser: realUser }));

let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  useInboxStore.setState({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {} } as any);
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const listed = () => [...document.querySelectorAll("[data-changes-stay] li")].map((el) => el.textContent);
const press = (el: HTMLElement) => act(async () => { el.click(); });
const show = async (el: React.ReactNode, until: () => boolean) => {
  mounted = await mountSurface(<MemoryRouter>{el}</MemoryRouter>);
  await mounted.waitFor(until, 3_000);
  expect(describeFailures(mounted)).toBe("");
};
const mine = (n: number, title: string, over = {}) => changeRow(n, { workspace: WS, user_id: VIEWER_ID, title, ...over });

test("sessions kept private name their team changes once each, and not the person's own", async () => {
  const by: Record<string, unknown> = { [ONE]: [mine(1, "Say why"), mine(2, "Mine alone", { workspace: `user:${VIEWER_ID}` })], [TWO]: [mine(1, "Say why"), mine(3, "Hold the line")] };
  answers["codeChanges:forConversation"] = ({ conversation_id }: { conversation_id: string }) => by[conversation_id];
  await show(<SessionsChangesStay ids={[ONE, TWO]} />, () => listed().length === 2);
  expect(listed().sort()).toEqual(["chg-1 Say why", "chg-3 Hold the line"]);
});

test("a repository no longer shared names the person's changes on it, not a teammate's nor another repository's", async () => {
  answers["codeChanges:list"] = [mine(1, "Say why"), mine(2, "A teammate's", { user_id: "someone" }), mine(3, "Elsewhere", { repository: "acme/other" })];
  await show(<RepositoryChangesStay teamId={TEAM_ID} repository="acme/app" />, () => listed().length > 0);
  expect(listed()).toEqual(["chg-1 Say why"]);
});

test("changes nobody could read are said so", async () => {
  await show(<RepositoryChangesStay teamId={TEAM_ID} repository="acme/app" />, () => listed().length > 0);
  expect(listed()).toEqual(["Not all read yet"]);
});

test("the share panel lists them once a choice takes the repository from its team, before the button that does it", async () => {
  answers["codeChanges:list"] = [mine(1, "Say why")];
  const applied: unknown[] = [];
  const props = { name: "app", paths: ["/src/app"], repository: "acme/app", projects: [], teams: [{ _id: TEAM_ID, name: "Union", visibility: "full" }], current: { kind: "team", teamId: TEAM_ID, teamName: "Union", shareSince: null }, busy: false, onApply: (c: unknown) => { applied.push(c); }, onClose: () => {} } as unknown as PanelProps;
  await show(<SharePanel {...props} />, () => !!q("[data-share-panel]"));
  expect(listed()).toEqual([]);
  await press([...document.querySelectorAll<HTMLElement>("[role=radio]")].find((b) => b.textContent === "Only me")!);
  await mounted!.waitFor(() => listed().length > 0, 3_000);
  expect(listed()).toEqual(["chg-1 Say why"]);
  expect(applied).toEqual([]);
});

test("stopping a shared folder's sync lists them in its dialog", async () => {
  answers["codeChanges:list"] = [mine(1, "Say why")];
  await show(<UnsyncDialog pending={{ path: "/src/app", paths: ["/src/app"], sessionCount: 2, stay: { teamId: TEAM_ID, repository: "acme/app" } }} busy={false} onUnsync={() => {}} onClose={() => {}} />, () => listed().length > 0);
  expect(listed()).toEqual(["chg-1 Say why"]);
});

test("Hidden asks with the list first, and with nothing to leave behind it applies on the press", async () => {
  answers["codeChanges:list"] = [mine(1, "Say why")];
  const said: string[] = [];
  const el = <HideAllReview team={{ _id: TEAM_ID, name: "Union" }} onHide={() => said.push("hidden")} onClose={() => said.push("closed")} />;
  await show(el, () => !!q("[data-switch-review]"));
  expect(q("[data-switch-review]")!.textContent).toContain("Every session you shared with it");
  expect(q("[data-switch-review]")!.textContent).toContain("chg-1 Say why");
  expect(said).toEqual([]);
  await press(q("[data-switch-confirm]")!);
  expect(said).toEqual(["hidden", "closed"]);
  await mounted!.unmount();
  said.length = 0;
  answers["codeChanges:list"] = [];
  useInboxStore.setState({ codeChanges: {} } as any);
  await show(el, () => said.length > 0);
  expect([said, q("[data-switch-review]")]).toEqual([["hidden", "closed"], null]);
});
