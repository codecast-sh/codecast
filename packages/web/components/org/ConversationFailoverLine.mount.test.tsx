// The failover line on the session itself (ct-108562): a role's standing
// session the failover sweep moved shows, in its conversation header and its
// inbox row, where it runs now, where it came from and a one-press Move back,
// with the machine names linking to the workspace's machines. The line is read
// off the role row on the org tree, so Move back or Keep here clears it.
// Run: bun test components/org/ConversationFailoverLine.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, KeyboardEvent: dom.window.KeyboardEvent, FocusEvent: dom.window.FocusEvent,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restore(); });

// The team machines a viewer may use come from a settings query; none here.
const realSettings = { ...(await import("../../hooks/useSyncSettings")) };
mock.module("../../hooks/useSyncSettings", () => ({ ...realSettings, useSettingsData: () => ({ data: [] }) }));

const React = await import("react");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConversationFailoverLine } = await import("./RoleFailoverNote");
const { useInboxStore } = await import("../../store/inboxStore");

const CONV = "conv-investing";
const failover = { at: 1, reason: "offline", owner_user_id: "me", from: { device_id: "mac", label: "Jason's MacBook", user_id: "me" }, to: { device_id: "c1", label: "cloud-1", user_id: "me" } };
const role = (over: any = {}) => ({
  _id: "role-1", short_id: "or-1", name: "Investing", handle: "investing", status: "active", scope_type: "user", scope_user_id: "me",
  host_user_id: "me", reports_to: { kind: "user", user_id: "me" }, standing: { conversation_id: CONV }, failover, ...over,
});
const tree = (roles: any[]) => ({ workspace: { kind: "user", id: "me", name: "Personal" }, people: [{ user_id: "me", name: "Me", is_me: true, role: "owner" }], roles, anchors: [] });

beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: "me", name: "Me" } as any,
    orgScope: null,
    orgTree: tree([role()]) as any,
    machineRoster: [{ device_id: "mac", last_seen: Date.now() }] as any,
  } as any);
});

async function mount(conversationId = CONV) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(ConversationFailoverLine, { conversationId }))); });
  return { host, unmount: () => act(async () => root.unmount()) };
}

test("a moved standing session shows from, to and Move back to the machine it left", async () => {
  const { host, unmount } = await mount();
  expect(host.querySelector("[data-head-failover]")?.getAttribute("data-head-failover")).toBe("moved");
  expect(host.querySelector("[data-failover-from]")?.textContent).toBe("Jason's MacBook");
  expect(host.querySelector("[data-failover-to]")?.textContent).toBe("cloud-1");
  expect(host.querySelector("[data-failover-back]")?.textContent).toBe(" Move back to Jason's MacBook");
  // The machine names open the workspace's machines: a personal role's are the person's own.
  expect(host.querySelector("[data-failover-from]")?.getAttribute("href")).toBe("/settings/devices?machines=personal");
  await unmount();
});

test("a team role's machine names open that team's shared machines", async () => {
  useInboxStore.setState({ orgTree: tree([role({ scope_type: "team", team_id: "team-union", scope_user_id: undefined })]) as any } as any);
  const { host, unmount } = await mount();
  expect(host.querySelector("[data-failover-to]")?.getAttribute("href")).toBe("/settings/devices?machines=team:team-union");
  await unmount();
});

test("another conversation, a stuck line or no failover shows nothing", async () => {
  const other = await mount("conv-other");
  expect(other.host.querySelector("[data-head-failover]")).toBeNull();
  await other.unmount();
  useInboxStore.setState({ orgTree: tree([role({ failover: { ...failover, to: undefined } })]) as any } as any);
  const stuck = await mount();
  expect(stuck.host.querySelector("[data-head-failover]")).toBeNull();
  await stuck.unmount();
});

test("Move back clears the line", async () => {
  const { host, unmount } = await mount();
  await act(async () => { (host.querySelector("[data-failover-back]") as HTMLButtonElement).click(); });
  expect(host.querySelector("[data-head-failover]")).toBeNull();
  await unmount();
});

test("Keep here clears the line", async () => {
  const { host, unmount } = await mount();
  await act(async () => { (host.querySelector("[data-failover-keep]") as HTMLButtonElement).click(); });
  expect(host.querySelector("[data-head-failover]")).toBeNull();
  await unmount();
});
