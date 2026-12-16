// The Vault page's Asked for section: a renewal (a stored secret an agent asked
// to have replaced) pins there once, marked "new value", and its decline keeps
// the secret; asks nobody repeated in a week fold under one row that opens in
// place; the pages a why names are links.
// Run: cd packages/web && bun test components/secrets/vaultAsks.mount.test.tsx
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/vault", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const convex = await import("convex/react");
mock.module("convex/react", () => ({
  ...convex,
  useAction: () => async () => null,
  useMutation: () => async () => ({}),
  useQuery: () => undefined,
  useQueries: (queries: Record<string, unknown>) => Object.fromEntries(Object.keys(queries).map((k) => [k, undefined])),
  useConvex: () => ({ query: async () => undefined, mutation: async () => undefined, action: async () => undefined }),
}));
const authState = await import("../../hooks/useServerAuthSettled");
mock.module("../../hooks/useServerAuthSettled", () => ({ ...authState, useServerAuthSettled: () => true, useServerIdentityLost: () => false }));
const realNav = await import("next/navigation");
mock.module("next/navigation", () => ({ ...realNav, useRouter: () => ({ push() {}, replace() {} }), useSearchParams: () => new URLSearchParams("") }));

const { useInboxStore } = await import("../../store/inboxStore");
const { syncMetaKey } = await import("../../hooks/syncMetaKeys");
const { VaultPage } = await import("./VaultPage");

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const base = { kind: "key", workspace: "team:tA", team_id: "tA", created_at: now - 40 * DAY };
const FRESH = { ...base, _id: "s1", short_id: "sec-1", name: "zz-fresh", status: "requested", updated_at: now - 60_000, request_why: "Publish the update: expo.dev > Settings > Access tokens" };
const OLD = { ...base, _id: "s2", short_id: "sec-2", name: "zz-old", status: "requested", updated_at: now - 30 * DAY, request_why: "Warm email sends" };
const RENEW = { ...base, _id: "s3", short_id: "sec-3", name: "zz-renew", status: "ready", updated_at: now - 40 * DAY, renewal: { why: "401 from Fly", at: now - 5 * 60_000, by_name: "Agent" } };
const PLAIN = { ...base, _id: "s4", short_id: "sec-4", name: "zz-plain", status: "ready", updated_at: now - DAY };

let root: Root;
const q = (sel: string) => document.querySelector(sel);
const asked = () => [...document.querySelectorAll("[data-vault-request]")].map((el) => el.getAttribute("data-vault-request"));

beforeEach(async () => {
  useInboxStore.setState((s: any) => ({
    currentUser: { ...(s.currentUser ?? {}), _id: "u1", name: "Ada", active_team_id: "tA" },
    teams: [{ _id: "tA", name: "Alpha" }],
    clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}), active_team_id: "tA" } },
    secrets: { s1: FRESH, s2: OLD, s3: RENEW, s4: PLAIN },
    pending: {},
    syncMeta: { ...(s.syncMeta ?? {}), [syncMetaKey("secrets", "viewer")]: { backfilledAt: 1 } },
  }));
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<VaultPage />));
});
afterEach(async () => {
  await act(async () => root.unmount());
});

test("a renewal pins with the requests, marked new value, and is not listed again below", () => {
  expect(asked()).toEqual(expect.arrayContaining(["zz-fresh", "zz-renew"]));
  expect(q("[data-vault-request='zz-renew'] [data-vault-renewal]")?.textContent).toBe("new value");
  expect(q("[data-vault-request='zz-renew']")?.textContent).toContain("401 from Fly");
  expect(q("[data-vault-row='zz-renew']")).toBeNull();
  expect(q("[data-vault-row='zz-plain']")).not.toBeNull();
});

test("an ask nobody repeated in a week folds under Older, and opens in place", async () => {
  expect(asked()).not.toContain("zz-old");
  const fold = q("[data-vault-older]") as HTMLButtonElement;
  expect(fold.getAttribute("data-vault-older")).toBe("closed");
  expect(fold.textContent).toContain("1");
  // A real click reaches the fold with the pointer over the list: entering it must keep the folded asks.
  await act(async () => fold.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
  expect(q("[data-vault-older]")?.getAttribute("data-vault-older")).toBe("closed");
  await act(async () => (q("[data-vault-older]") as HTMLButtonElement).click());
  expect(asked()).toContain("zz-old");
  expect(q("[data-vault-older]")?.getAttribute("data-vault-older")).toBe("open");
});

test("the page a why names is a link that opens in a new tab", () => {
  const link = q("[data-vault-request='zz-fresh'] [data-vault-why-link]") as HTMLAnchorElement;
  expect(link.textContent).toBe("expo.dev");
  expect(link.getAttribute("href")).toBe("https://expo.dev");
  expect(link.getAttribute("target")).toBe("_blank");
});

test("declining a renewal keeps the secret and clears only the ask", async () => {
  const decline = q("[data-vault-request='zz-renew'] [data-vault-request-decline]") as HTMLButtonElement;
  await act(async () => decline.click());
  const row = (useInboxStore.getState() as any).secrets.s3;
  expect(row).toBeDefined();
  expect(row.renewal).toBeUndefined();
  expect(asked()).not.toContain("zz-renew");
  expect(q("[data-vault-row='zz-renew']")).not.toBeNull();
});
