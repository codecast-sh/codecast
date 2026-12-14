// The header owners menu on a role's own session (ct-111274). That session
// belongs to whoever the role reports to (S28), and the server refuses every
// owner-list change on it (sessionOwnership.performReparentSession). So the menu
// must not stage a teammate, a leave and a Save the server will refuse; picking
// a teammate moves the role instead, as OwnersBadge's SeatReportsToItems does.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "Element", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "KeyboardEvent", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DocumentFragment"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
Object.defineProperty(globalThis, "PointerEvent", { configurable: true, value: dom.window.MouseEvent });
(dom.window as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(dom.window as any).HTMLElement.prototype.scrollIntoView ??= () => {};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { getFunctionName } = await import("convex/server");
const convex = await import("convex/react");
const replies = new Map<string, any>();
mock.module("convex/react", () => ({
  ...convex,
  useQueries: (queries: Record<string, any>) => Object.fromEntries(Object.entries(queries).map(([key, request]) => [key, replies.get(getFunctionName(request.query))])),
  useMutation: () => async () => null,
}));
const { MemoryRouter } = await import("react-router");
const { closeDomWindow } = await import("../../test-helpers/domGlobals");
const { withTeamRoster } = await import("../../test-helpers/teamRoster");
const { useInboxStore } = await import("../../store/inboxStore");
const { OwnersSegment } = await import("../OwnersMenu");
const { applySessionOwnersRead } = await import("../../hooks/useSyncSessionOwners");

const SEAT = "s".repeat(32);
const ROLE = "r_partnerships";
const me = { _id: "me", name: "Jason Benn" };
const ashot = { _id: "ashot", name: "Ashot Petrosian" };
const roleRow = { _id: ROLE, short_id: "or-1", name: "Partnerships lead", handle: "partnerships", status: "active", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: "me" }, scope_type: "team", host_user_id: "me", standing: { conversation_id: SEAT } };
const myRow = { user_id: "me", name: me.name, email: null, added_by: "me", added_at: 1 };

const sent: Array<{ action: string; args: any[] }> = [];
const owner = {};
const container = document.getElementById("root")!;
const root = createRoot(container);
afterAll(async () => {
  await act(async () => root.unmount());
  useInboxStore.getState()._clearDispatch(owner);
  closeDomWindow(dom);
});

beforeEach(async () => {
  await act(async () => root.render(null));
  sent.length = 0;
  useInboxStore.setState({
    currentUser: me as any,
    ...withTeamRoster([me, ashot], { clientState: useInboxStore.getState().clientState }),
    pending: {},
    sessionOwners: {},
    orgTree: { roles: [roleRow], anchors: [], people: [], workspace: { kind: "team", id: "fixture-team" } } as any,
    sessions: { [SEAT]: { _id: SEAT, session_id: SEAT, title: "Partnerships lead", user_id: "me", updated_at: 1, owners_model: true, owned_by_me: true, standing_role_id: ROLE } as any },
    conversations: { [SEAT]: { _id: SEAT, title: "Partnerships lead", user_id: "me", standing_role_id: ROLE } as any },
  } as any);
  useInboxStore.getState()._setDispatch(async (action, args) => { sent.push({ action, args }); return null; }, { owner });
  replies.set("sessionOwnership:listOwnerCandidates", { team_members: [me, ashot] });
  // The read as the server gives it for a seat: its owner is the person the role reports to.
  applySessionOwnersRead(SEAT, {
    session_owners: true, conversation_id: SEAT, people: [myRow], role: null, parent_session: null,
    implicit_starter: null, starter_id: "me", role_started: false, can_edit: true, owners_changed_at: 1,
  });
});

const render = async (node: React.ReactNode) => { await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>)); };
const $ = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const $$ = (sel: string) => [...document.querySelectorAll(sel)] as HTMLElement[];
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { (el as HTMLElement).click(); }); };
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const enabled = (el: HTMLElement | null) => !!el && !el.hasAttribute("disabled");
const ownersSent = () => sent.filter((x) => x.action === "applySessionOwners");

test("adding a teammate, leaving and saving sends no owners change the server refuses", async () => {
  await render(<OwnersSegment conversationId={SEAT} />);
  await click($("[data-owners-seg]"));
  // Everything the menu offers for this: add Ashot, leave, Save.
  const addAshot = $('[data-owner-candidate="p:ashot"] .own-plus') ?? $('[data-owner-candidate="p:ashot"]');
  if (addAshot) await click(addAshot);
  const leave = $('[data-owner-row="p:me"] .own-x');
  if (enabled(leave)) await click(leave);
  const save = $("[data-owners-save]");
  if (enabled(save)) await click(save);
  await settle();
  expect(ownersSent().map((x) => x.args[1])).toEqual([]);
});

test("picking a teammate in the menu moves the role to report to them", async () => {
  await render(<OwnersSegment conversationId={SEAT} />);
  await click($("[data-owners-seg]"));
  const menu = $("[data-owners-menu]") ?? document.body;
  const pick = [...menu.querySelectorAll<HTMLElement>('[data-owner-candidate], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], button')]
    .find((el) => el.textContent?.includes("Ashot Petrosian"));
  await click(pick ?? null);
  const save = $("[data-owners-save]");
  if (enabled(save)) await click(save);
  await settle();
  expect(sent.filter((x) => x.action === "reparentOrgRole").map((x) => x.args.slice(0, 2))).toEqual([[ROLE, { kind: "user", user_id: "ashot" }]]);
  expect(ownersSent()).toEqual([]);
});
