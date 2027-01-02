// Closing the bell marks read the lines it listed when it opened, and nothing
// else: a backlog behind those lines stays unread until the person asks for
// all of it. One write per closing, however many lines were listed.
// Run: bun test components/__tests__/notificationBellClose.mount.test.tsx
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
const DOM_GLOBAL = /^(window|document|navigator|localStorage|getComputedStyle|requestAnimationFrame|cancelAnimationFrame|Node|NodeFilter|Element|Text|Range|Selection|Document\w*|MutationObserver|DOMRect\w*|HTML\w*Element|SVG\w*Element|\w*Event)$/;
for (const key of Object.getOwnPropertyNames(dom.window)) {
  if (DOM_GLOBAL.test(key)) Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom as any));

const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: undefined }) }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { NotificationBell } = await import("../NotificationBell");
const { firstPress } = await import("../../lib/firstPress");

const id = (n: number) => `n${String(n).padStart(31, "0")}`;
const row = (n: number, over: Record<string, unknown> = {}) => ({
  _id: id(n), type: "mention", message: `Line ${n}`, created_at: 1_000 + n, read: false, ...over,
});
const load = (rows: any[]) => useInboxStore.setState({ notifications: Object.fromEntries(rows.map((r) => [r._id, r])) } as any);
const unread = () => (Object.values(useInboxStore.getState().notifications) as any[]).filter((n) => !n.read).map((n) => n._id).sort();

let dispatches: Array<{ action: string; args: any }> = [];
beforeEach(() => {
  dispatches = [];
  useInboxStore.setState({ pending: {} } as any);
  useInboxStore.getState()._setDispatch(async (action: string, args: any) => { dispatches.push({ action, args }); });
});

async function withBell(run: (press: (count?: number) => Promise<void>, host: HTMLElement) => Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><NotificationBell /></MemoryRouter>));
  // `count`: which press of a quick run it is, as the browser says it; 0 is the keyboard's.
  const press = (count = 0) => act(async () => {
    host.querySelector('[aria-label="Notifications"]')!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, detail: count }));
  });
  try { await run(press, host); } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}
const readWrites = () => dispatches.filter((d) => /Notification/.test(d.action));

describe("closing the bell", () => {
  test("marks the 20 lines it listed, in one write, and leaves the backlog unread", async () => {
    // The newest 50 of a larger backlog: what the list query ever loads.
    load(Array.from({ length: 50 }, (_, i) => row(i)));
    await withBell(async (press, host) => {
      await press();
      expect(host.textContent).toContain("Line 30");
      expect(host.textContent).not.toContain("Line 29");
      expect(readWrites()).toEqual([]);
      await press();
    });
    const listed = Array.from({ length: 20 }, (_, i) => id(49 - i));
    expect(readWrites()).toEqual([{ action: "markNotificationsRead", args: [listed] }]);
    expect(unread()).toEqual(Array.from({ length: 30 }, (_, i) => id(i)));
    // Held against the next list sync until the server echoes it; the rest is not.
    const { pending } = useInboxStore.getState();
    expect(pending[`notifications:${id(49)}:read`]).toBeTruthy();
    expect(pending[`notifications:${id(29)}:read`]).toBeFalsy();
  });

  test("a line that arrives while it is open stays unread", async () => {
    load([row(1), row(2)]);
    await withBell(async (press) => {
      await press();
      await act(async () => load([row(1), row(2), row(3)]));
      await press();
    });
    expect(readWrites()).toEqual([{ action: "markNotificationsRead", args: [[id(2), id(1)]] }]);
    expect(unread()).toEqual([id(3)]);
  });

  test("a folded burst is one line: all its sessions are marked", async () => {
    load([
      row(9, { type: "sessions_need_input" }),
      ...Array.from({ length: 5 }, (_, i) => row(i + 1, { type: "session_idle" })),
    ]);
    await withBell(async (press) => { await press(); await press(); });
    expect(readWrites().map((d) => d.args[0].length)).toEqual([6]);
    expect(unread()).toEqual([]);
  });

  test("writes nothing when every listed line was read already", async () => {
    load([row(1, { read: true })]);
    await withBell(async (press) => { await press(); await press(); });
    expect(readWrites()).toEqual([]);
  });

  test("a line read while it was open is not sent again", async () => {
    load([row(1), row(2)]);
    await withBell(async (press) => {
      await press();
      await act(async () => useInboxStore.getState().markNotificationRead(id(2)));
      await press();
    });
    expect(readWrites().at(-1)).toEqual({ action: "markNotificationsRead", args: [[id(1)]] });
    expect(readWrites()).toHaveLength(2);
  });
});

describe("a double-click on the bell", () => {
  const open = (host: HTMLElement) => !!host.textContent?.includes("Line 1");

  test("leaves the list open with every line unread, and one later press shuts it and marks them", async () => {
    load([row(1), row(2)]);
    await withBell(async (press, host) => {
      await press(1);
      await press(2);
      await press(3);
      expect(open(host)).toBe(true);
      expect(readWrites()).toEqual([]);
      expect(unread()).toEqual([id(1), id(2)]);
      await press(1);
      expect(open(host)).toBe(false);
    });
    expect(readWrites()).toHaveLength(1);
    expect(unread()).toEqual([]);
  });

  test("on an open list shuts it once", async () => {
    load([row(1)]);
    await withBell(async (press, host) => {
      await press(1);
      await press(1);
      await press(2);
      expect(open(host)).toBe(false);
    });
    expect(readWrites()).toHaveLength(1);
  });
});

// The account menu and Recently viewed toggle through the same guard.
test("firstPress passes the first press and the keyboard's, and no later press of a run", () => {
  const passed: number[] = [];
  const press = firstPress((e) => passed.push(e.detail));
  for (const detail of [0, 1, 2, 3]) press({ detail } as any);
  expect(passed).toEqual([0, 1]);
});
