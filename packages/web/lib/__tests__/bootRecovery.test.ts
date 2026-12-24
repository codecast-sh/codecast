import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { recoverFailedBoot } from "../bootRecovery";

// The app's chunk not loading left the page empty for good: the reload guard
// is part of the chunk that is missing. In the call window, which is hidden,
// that was every huddle on the machine (ct-118197).

const realWindow = (globalThis as any).window;
const realStorage = (globalThis as any).sessionStorage;
const MISSING = new TypeError("Failed to fetch dynamically imported module: https://codecast.sh/assets/boot-x.js");
let reloads = 0;

function page(isCallPanelWindow: boolean) {
  reloads = 0;
  const held = new Map<string, string>();
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => held.get(k) ?? null,
    setItem: (k: string, v: string) => void held.set(k, v),
    removeItem: (k: string) => void held.delete(k),
  };
  (globalThis as any).window = {
    __CODECAST_ELECTRON__: { isCallPanelWindow },
    location: { reload: () => (reloads += 1) },
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  (globalThis as any).window = realWindow;
  (globalThis as any).sessionStorage = realStorage;
});

test("the call window loads again by itself", () => {
  page(true);
  expect(() => recoverFailedBoot(MISSING)).toThrow(MISSING);
  jest.advanceTimersByTime(3_000);
  expect(reloads).toBe(1);
});

test("a window with a person in it reloads once, then leaves them the Reload button", () => {
  page(false);
  expect(() => recoverFailedBoot(MISSING)).toThrow();
  expect(() => recoverFailedBoot(MISSING)).toThrow();
  expect(reloads).toBe(1);
});
