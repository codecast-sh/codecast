import { afterEach, describe, expect, it } from "bun:test";
import { __viewNavSimSlots, freshHomeLaunchPending } from "../viewNav";

// ct-104787: "Open app" on the marketing site is a client-side link to /inbox.
// The document loaded on the marketing page, so this is not a fresh open of
// the app, and the person must land on their sessions, not the new-session
// landing page. The fresh-launch read must decide from the page the document
// loaded on, whenever the module happens to be imported.

const realWindow = (globalThis as any).window;
const realGetEntries = performance.getEntriesByType;
const nav = __viewNavSimSlots();
const saved = nav.get();

function openWindow(loadedAt: string, nowAt: string) {
  (globalThis as any).window = { location: { pathname: nowAt, search: "", href: `https://codecast.sh${nowAt}` } };
  (performance as any).getEntriesByType = (kind: string) =>
    kind === "navigation" ? [{ type: "navigate", name: `https://codecast.sh${loadedAt}` }] : [];
  // A window whose fresh-launch read has not happened yet (first import now).
  nav.set({ pendingSource: null, appliedNavCount: 0, freshHomeLaunch: null });
}

afterEach(() => {
  (globalThis as any).window = realWindow;
  (performance as any).getEntriesByType = realGetEntries;
  nav.set(saved);
});

describe("fresh home launch after arriving from the marketing site", () => {
  it("is not fresh when the document loaded on /pricing and went to /inbox client-side", () => {
    openWindow("/pricing", "/inbox");
    expect(freshHomeLaunchPending()).toBe(false);
  });

  it("is not fresh when the document loaded on the marketing home / and went to /inbox client-side", () => {
    openWindow("/", "/inbox");
    expect(freshHomeLaunchPending()).toBe(false);
  });

  it("is still fresh when the document loaded directly at /inbox", () => {
    openWindow("/inbox", "/inbox");
    expect(freshHomeLaunchPending()).toBe(true);
  });
});
