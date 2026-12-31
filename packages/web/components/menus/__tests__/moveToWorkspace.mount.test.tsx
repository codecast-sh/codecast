// "Move to workspace" in the session menu (docs/architecture/changes.md CH14, rule 14): a move out of a team lists the
// changes the team keeps before it goes, and the menu stays until that is answered. One into a team says who reads it then.
// Run: cd packages/web && bun test --isolate components/menus/__tests__/moveToWorkspace.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";
import { changeRow } from "../../../test-helpers/codeChanges";
import type { InboxSession } from "../../../store/inboxStore";

const { mountSurface } = installDom("https://app.test/inbox");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { MoveToWorkspaceSubmenu } = await import("../MoveToWorkspace");
const { CtxMenuClose } = await import("../../ui/context-menu");
const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("../../ui/dropdown-menu");

const SES = "ses1".padEnd(32, "0");
const OTHER = "k970000000000000000000000000002m";
const { moveSessionToWorkspace: real, teams: realTeams } = useInboxStore.getState();
afterAll(() => useInboxStore.setState({ moveSessionToWorkspace: real, teams: realTeams }));

const moved: unknown[][] = [];
let closed = 0;
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => {
  moved.length = 0; closed = 0;
  for (const k of Object.keys(answers)) delete answers[k];
  useInboxStore.setState({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, teams: [{ _id: TEAM_ID, name: "Union" }, { _id: OTHER, name: "Acme" }], moveSessionToWorkspace: (...a: unknown[]) => { moved.push(a); } } as any);
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === name)!;
const review = () => document.querySelector<HTMLElement>("[data-switch-review]");
const press = (el: HTMLElement) => act(async () => { el.click(); });
async function pick(name: string, session: Partial<InboxSession>) {
  const row = { _id: SES, title: "Fix the stop", user_id: VIEWER_ID, team_id: TEAM_ID, ...session } as InboxSession;
  useInboxStore.setState({ sessions: { [SES]: row } } as any);
  mounted = await mountSurface(
    <MemoryRouter>
      <DropdownMenu open>
        <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
        <DropdownMenuContent><CtxMenuClose.Provider value={() => { closed++; }}><MoveToWorkspaceSubmenu session={row} /></CtxMenuClose.Provider></DropdownMenuContent>
      </DropdownMenu>
    </MemoryRouter>,
  );
  await press(item("Move to workspace"));
  await mounted.waitFor(() => !!item(name), 3_000);
  await press(item(name));
}
const shared = { is_private: false, team_visibility: "full" } as Partial<InboxSession>;

test("out of a team it lists what stays, and moves only on the review's button", async () => {
  answers["codeChanges:forConversation"] = [changeRow(1, { workspace: `team:${TEAM_ID}`, title: "Say why" })];
  await pick("Personal", shared);
  await mounted!.waitFor(() => !!review(), 3_000);
  expect(review()!.textContent).toContain("chg-1 Say why");
  expect([moved, closed]).toEqual([[], 0]);
  await press(document.querySelector<HTMLElement>("[data-switch-confirm]")!);
  expect([moved, closed]).toEqual([[[SES, null]], 1]);
});

test("out of a team with nothing left behind it moves without asking, and the menu closes", async () => {
  answers["codeChanges:forConversation"] = [];
  await pick("Personal", shared);
  await mounted!.waitFor(() => closed > 0, 3_000);
  expect([moved, closed, review()]).toEqual([[[SES, null]], 1, null]);
});

test("from one team to another, one review says who reads it now and what the first team keeps", async () => {
  answers["codeChanges:forConversation"] = [changeRow(1, { workspace: `team:${TEAM_ID}`, title: "Say why" })];
  await pick("Acme", shared);
  await mounted!.waitFor(() => !!review(), 3_000);
  expect(review()!.textContent).toContain("Everyone in Acme");
  expect(review()!.textContent).toContain("chg-1 Say why");
  expect(moved).toEqual([]);
  await press(document.querySelector<HTMLElement>("[data-switch-confirm]")!);
  expect([moved, closed]).toEqual([[[SES, OTHER]], 1]);
});

test("from one team to another with nothing left behind it still says who reads it now", async () => {
  answers["codeChanges:forConversation"] = [];
  await pick("Acme", shared);
  await mounted!.waitFor(() => !!review(), 3_000);
  expect(review()!.textContent).toContain("Everyone in Acme");
  expect(review()!.textContent).not.toContain("Stays");
  expect(moved).toEqual([]);
});

test("out of Personal it leaves nothing behind, and asks only who it is shared with", async () => {
  await pick("Union", { is_private: true, team_visibility: "private" } as Partial<InboxSession>);
  expect(review()!.textContent).toContain("Everyone in Union");
  expect(review()!.textContent).not.toContain("Stays");
  await press(document.querySelector<HTMLElement>("[data-switch-confirm]")!);
  expect(moved).toEqual([[SES, TEAM_ID]]);
});
