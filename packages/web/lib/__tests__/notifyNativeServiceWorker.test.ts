import { test, expect } from "bun:test";
import { notifyNative } from "../desktop";

// ct-108885 / eg-6282: Chrome on Android (and any browser where page-level
// notifications are only allowed through the service worker) exposes
// `Notification` with permission "granted" but throws "Illegal constructor"
// from `new Notification(...)`. The banner must go up through the service
// worker's registration instead of crashing the delivery.
test("a browser that forbids new Notification() still shows the banner via the service worker", async () => {
  const g = globalThis as any;
  const prev = { window: g.window, document: g.document, Notification: g.Notification };
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const shown: any[] = [];
  const registration = {
    showNotification: async (title: string, opts: any) => { shown.push({ title, ...opts }); },
  };
  g.window = { focus: () => {}, location: { href: "" } };
  g.document = { hasFocus: () => false };
  g.Notification = class {
    static permission = "granted";
    constructor() {
      throw new TypeError("Failed to construct 'Notification': Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
    }
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      ...(prevNavigator?.value ?? {}),
      serviceWorker: {
        ready: Promise.resolve(registration),
        getRegistration: async () => registration,
        controller: {},
      },
    },
  });
  try {
    const result = await notifyNative("Agent needs you", "Approve the deploy?", {
      conversationId: "sw-android-1",
      kind: "permission_request",
      key: "sw-android-1",
    });
    expect(result).toBe(true);
    expect(shown.length).toBe(1);
    expect(shown[0].title).toBe("Agent needs you");
    expect(shown[0].body).toBe("Approve the deploy?");
  } finally {
    Object.assign(g, prev);
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});
