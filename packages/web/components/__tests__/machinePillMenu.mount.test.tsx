// ct-106893: the machine pill menu opened on plain explanatory lines ("Runs
// under X's account", "Moving to your machine uses your account and billing.")
// drawn above the move entries. They read as the control a person came for,
// so people clicked them over and over and nothing happened (replay rp-37285).
// The menu must open on what a person can do: nothing that is neither a menu
// item nor the section's heading sits above the first move entry.
import { afterAll, expect, test, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
Object.defineProperty(globalThis, "PointerEvent", { configurable: true, value: dom.window.MouseEvent });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { getFunctionName } = await import("convex/server");
const convex = { ...(await import("convex/react")) };
const replies = new Map<string, any>();
mock.module("convex/react", () => ({
  ...convex,
  useQueries: (queries: Record<string, any>) => Object.fromEntries(Object.entries(queries).map(([key, request]) => [key, replies.get(getFunctionName(request.query))])),
  useMutation: () => () => new Promise<void>(() => {}),
}));
const { useInboxStore } = await import("../../store/inboxStore");
const { ConversationAssignmentBadge } = await import("../AssignmentBadge");
const { withTeamRoster } = await import("../../test-helpers/teamRoster");

const id = "c".repeat(32);
const me = { _id: "me", name: "Armen" };
const runner = { _id: "ashot", name: "Ashot Petrosian" };
const devices = [
  { device_id: "mine", label: "Armen MacBook", platform: "darwin", online: true, is_remote: false, last_seen: Date.now(), local_project_roots: [] },
];
const foreign = { device_id: "theirs", label: "Ashot MacBook", platform: "darwin", online: true, is_remote: false, last_seen: Date.now(), runner: { name: "Ashot Petrosian", is_bot: false } };
useInboxStore.setState({
  currentUser: me as any,
  ...withTeamRoster([me, runner], { clientState: useInboxStore.getState().clientState }),
  machineRoster: devices,
  sessions: {},
  conversations: { [id]: { _id: id, user_id: runner._id } },
  // The owners model is on for this session: its owners read is cached.
  sessionOwners: { [id]: { _id: id, people_ids: [runner._id], people_info: { [runner._id]: { name: runner.name } } } },
} as any);
replies.set("devices:listDevices", devices);
replies.set("devices:ownerDeviceDisplay", foreign);
replies.set("sessionOwnership:listOwners", { conversation_id: id, owners: [{ user_id: runner._id, name: runner.name }] });
replies.set("sessionOwnership:listOwnerCandidates", { team_members: [me, runner] });

const container = document.getElementById("root")!;
const root = createRoot(container);
afterAll(async () => { await act(async () => root.unmount()); closeDomWindow(dom); });

test("the machine pill menu opens on its move entries, not on plain lines that look clickable", async () => {
  await act(async () => {
    root.render(<ConversationAssignmentBadge conversation={{ _id: id, user_id: runner._id, owner_device_id: "theirs", user: { name: runner.name } }} guest={false} isOwner={false} compact={false} />);
  });
  const trigger = container.querySelector<HTMLElement>("[data-runner-device]");
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new (window as any).MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
  });
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  expect(menu).not.toBeNull();
  const items = [...menu!.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.length).toBeGreaterThan(0);
  const firstItem = items[0];

  // Every piece of text above the first move entry that is neither a menu item
  // nor the section heading ("Run on device · which machine") is a dead line
  // dressed as a control.
  const dead: string[] = [];
  for (const el of menu!.children) {
    if (el === firstItem || el.contains(firstItem)) break;
    const text = el.textContent?.trim();
    if (!text) continue;
    if (el.getAttribute("role") === "menuitem" || el.getAttribute("role") === "separator") continue;
    if (/^Run on device/.test(text)) continue;
    dead.push(text);
  }
  expect(dead).toEqual([]);
});
