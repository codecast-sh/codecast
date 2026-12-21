// The overload alert's "Park idle sessions" (ct-107595): the row carries the
// action, a press asks the machine to park and does not open the alert, the
// button reads as requested from the machine's report row while the request is
// live, and other rows carry no action.
// Run: bun test components/__tests__/parkIdleSessionsAction.mount.test.tsx
import { afterAll, describe, expect, test } from "bun:test";
import { IDLE_PARK_REQUEST_FRESH_MS } from "@codecast/shared/contracts";

const overload = {
  _id: "n1",
  type: "machine_overloaded",
  entity_type: "machine",
  entity_id: "mac-1",
  actor_name: "Puneet's MacBook",
  message: "Puneet's MacBook is overloaded. Memory pressure for 12 min.",
  created_at: 1000,
  read: false,
};

describe("ParkIdleSessionsAction on the overload alert", () => {
  let dom: any;
  afterAll(async () => {
    const { closeDomWindow } = await import("../../test-helpers/domGlobals");
    if (dom) closeDomWindow(dom.window);
  });

  test("the alert parks from where it is read, and says so until the request goes stale", async () => {
    const { JSDOM } = await import("jsdom");
    dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
    const DOM_GLOBAL = /^(window|document|navigator|getComputedStyle|requestAnimationFrame|cancelAnimationFrame|Node|NodeFilter|Element|Text|Range|Selection|Document\w*|MutationObserver|DOMRect\w*|HTML\w*Element|SVG\w*Element|\w*Event)$/;
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (DOM_GLOBAL.test(key)) Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
    }
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { act } = React;
    const { NotificationRow } = await import("../notifications/NotificationRow");
    const { useInboxStore } = await import("../../store/inboxStore");

    const real = useInboxStore.getState().requestIdlePark;
    const asked: string[] = [];
    useInboxStore.setState({
      machineResources: { r1: { _id: "r1", device_id: "mac-1" } } as any,
      requestIdlePark: (async (deviceId: string) => { asked.push(deviceId); }) as any,
    });

    const opened: string[] = [];
    const root = createRoot(document.getElementById("root")!);
    const render = (n: any) => act(async () => {
      root.render(React.createElement(NotificationRow, { notification: n, onOpen: (x: any) => opened.push(x._id), size: "page" }));
    });

    await render(overload);
    const park = () => document.querySelector("[data-park-idle]") as HTMLButtonElement;
    expect(park()).toBeTruthy();
    expect(park().textContent).toBe("Park idle sessions");
    expect(park().disabled).toBe(false);
    // Two buttons side by side, never one inside the other.
    expect(park().closest("button")).toBe(park());
    expect(park().parentElement?.closest("button")).toBeNull();

    await act(async () => { park().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    expect(asked).toEqual(["mac-1"]);
    expect(opened).toEqual([]);

    // The row itself still opens the alert.
    const row = [...document.querySelectorAll("button")].find((b) => b !== park())!;
    await act(async () => { row.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    expect(opened).toEqual(["n1"]);

    // The real action stamps the machine's row on the draft, and the button
    // reads that stamp: requested, and not pressable again.
    useInboxStore.setState({ requestIdlePark: real });
    const before = Date.now();
    await act(async () => { useInboxStore.getState().requestIdlePark("mac-1").catch(() => {}); });
    const stamped = (useInboxStore.getState().machineResources as any).r1.idle_park_requested_at;
    expect(stamped).toBeGreaterThanOrEqual(before);
    await render({ ...overload });
    expect(park().textContent).toBe("Parking idle sessions");
    expect(park().disabled).toBe(true);

    // A stale request reads as ready again (the clock is read to the minute).
    await act(async () => {
      useInboxStore.setState({ machineResources: { r1: { _id: "r1", device_id: "mac-1", idle_park_requested_at: Date.now() - IDLE_PARK_REQUEST_FRESH_MS - 5 * 60_000 } } as any });
    });
    expect(park().textContent).toBe("Park idle sessions");

    // Any other alert carries no action.
    await render({ ...overload, _id: "n2", type: "session_idle", entity_type: undefined, entity_id: undefined });
    expect(park()).toBeNull();
    await act(async () => root.unmount());
  });
});
