// The Notifications settings page when push is off in the app but the browser
// already allows notifications (ct-103849). The Delivery section must not say
// two opposite things a row apart ("All push notifications are off" over a
// green "On" badge), and the way to turn push on must be a control a person
// can read, not only the unlabeled switch in the section header.
// Run: cd packages/web && bun test app/settings/notifications/page.mount.test.tsx
import { afterAll, test } from "bun:test";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { realInboxStore, restoreInboxStoreAfterAll } from "../../../components/__tests__/mockInboxStore";

restoreInboxStoreAfterAll();
import assert from "node:assert/strict";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/settings/notifications", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "getComputedStyle"]) {
  const value = (dom.window as any)[key];
  if (value !== undefined) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const { mock } = await import("bun:test");
const React = await import("react");
const { act } = React;

// Push off in the app; the browser has granted the permission.
const fx: any = {
  user: { _id: "u_me", notifications_enabled: false, notification_preferences: {}, muted_members: [] },
  permission: "granted",
};
const updates: any[] = [];
const state: any = {
  teamMembers: [],
  teams: [],
  currentUser: fx.user,
  updateNotificationSettings: (patch: any) => {
    updates.push(patch);
    Object.assign(fx.user, patch);
  },
};
const useInboxStore = Object.assign((sel: any) => sel(state), { getState: () => state, setState: () => {}, subscribe: () => () => {} });
mock.module("../../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore, useTrackedStore: () => state }));
mock.module("../../../lib/activeTeam", () => ({ teamMembersOf: () => [] }));
mock.module("../../../hooks/useCurrentUser", () => ({ useCurrentUser: () => ({ user: { ...fx.user } }) }));
const realOsHooks = { ...(await import("../../../hooks/useOsPermissions")) };
mock.module("../../../hooks/useOsPermissions", () => ({
  ...realOsHooks,
  useOsPermission: () => ({ readiness: fx.permission, refresh: async () => {} }),
}));
mock.module("../../../components/settings/SessionNotifySettings", () => ({ SessionNotifySettings: () => null }));

const { createRoot } = await import("react-dom/client");
const { default: NotificationsSettingsPage } = await import("./page");
const root = createRoot(document.getElementById("root")!);
const render = async () => { await act(async () => { root.render(React.createElement(NotificationsSettingsPage)); }); };

function deliverySection(): Element {
  const h3 = [...document.querySelectorAll("h3")].find((h) => h.textContent?.trim() === "Delivery");
  assert.ok(h3, "the Delivery section is on the page");
  return h3.closest("section")!;
}

test("push off + browser granted: nothing in Delivery reads as push being on", async () => {
  fx.user.notifications_enabled = false;
  fx.permission = "granted";
  await render();
  const section = deliverySection();
  assert.match(section.textContent ?? "", /All push notifications are off/);
  // No element whose whole text is "On" (the green badge), and no wording
  // that says notifications are on, anywhere in the section.
  const onBadges = [...section.querySelectorAll("*")].filter((el) => el.textContent?.trim() === "On");
  assert.equal(onBadges.length, 0, `Delivery shows an "On" badge under "All push notifications are off": ${onBadges.map((e) => e.outerHTML).join(" ")}`);
  assert.ok(!/\b(push notifications are on|notifications are on)\b/i.test(section.textContent ?? ""), "no wording says push is on");
});

test("push off: a labeled control in Delivery turns push on", async () => {
  fx.user.notifications_enabled = false;
  fx.permission = "granted";
  updates.length = 0;
  await render();
  const section = deliverySection();
  // A control with visible text about push: a button saying so, or a switch
  // inside a row whose visible text names push notifications. The header's
  // switch carries only an aria-label, so it does not count.
  const named = /push notification|turn on push|push/i;
  const controls = [...section.querySelectorAll("button, [role=switch]")].filter((el) => {
    if (named.test(el.textContent ?? "")) return true;
    for (let p = el.parentElement; p && p !== section; p = p.parentElement) {
      const t = [...p.childNodes].filter((n) => !(n as Element).contains?.(el)).map((n) => n.textContent ?? "").join(" ");
      if (/push notification|turn on push/i.test(t)) return true;
    }
    return false;
  });
  assert.ok(controls.length > 0, "with push off, Delivery has no visibly labeled control to turn push on (only the unlabeled header switch)");
  await act(async () => { (controls[0] as HTMLElement).click(); });
  assert.deepEqual(updates.at(-1), { notifications_enabled: true });
  await render();
  assert.match(deliverySection().textContent ?? "", /Push notifications are on\./);
});
