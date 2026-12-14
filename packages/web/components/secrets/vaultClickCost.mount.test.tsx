// A click on the Vault answers in work that does not grow with the list
// (ct-110811). In a replay, opening a secret froze the page for 720 ms, most
// of it forced layout inside the click handler: opening a row beside the list
// rewrote every row into the narrow grid, and closing it laid every row's env
// chips out again and measured them (RowChips), so a vault of a few hundred
// secrets paid for each one on every open and close.
// Run: cd packages/web && bun test components/secrets/vaultClickCost.mount.test.tsx
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/vault", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "FocusEvent", "HTMLInputElement", "HTMLTextAreaElement", "sessionStorage", "localStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

let WIDTH = 1400;
let reads: string[] = [];
const site = (name: string) => `${name} ${new Error().stack!.split("\n").find((l) => l.includes("/packages/web/") && !l.includes(".test.") && !l.includes("/node_modules/"))?.trim().replace(/^at /, "").replace(/\(.*\/packages\/web\//, "(") ?? "?"}`;
const geo = (name: string, v: () => number) => ({ get() { reads.push(site(name)); return v(); }, configurable: true });
const W = dom.window as any;
Object.defineProperties(W.HTMLElement.prototype, {
  offsetWidth: geo("offsetWidth", () => 60), offsetHeight: geo("offsetHeight", () => 44),
  clientWidth: geo("clientWidth", () => 300), clientHeight: geo("clientHeight", () => 44),
  scrollWidth: geo("scrollWidth", () => 300), scrollHeight: geo("scrollHeight", () => 44),
});
W.HTMLElement.prototype.getBoundingClientRect = function () { reads.push(site("getBoundingClientRect")); return { x: 0, y: 0, top: 0, left: 0, right: WIDTH, bottom: 800, width: WIDTH, height: 800, toJSON() {} }; };
W.HTMLElement.prototype.scrollIntoView = function () { reads.push(site("scrollIntoView")); };
const realFocus = W.HTMLElement.prototype.focus;
W.HTMLElement.prototype.focus = function (o?: any) { reads.push(site("focus")); return realFocus.call(this, o); };
const realCS = W.getComputedStyle.bind(W);
W.getComputedStyle = (el: Element, p?: string) => { reads.push(site("getComputedStyle")); return realCS(el, p); };
(globalThis as any).getComputedStyle = W.getComputedStyle;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const convex = await import("convex/react");
mock.module("convex/react", () => ({
  ...convex,
  useAction: () => async () => ({}), useMutation: () => async () => ({}), useQuery: () => undefined,
  useQueries: (q: Record<string, unknown>) => Object.fromEntries(Object.keys(q).map((k) => [k, undefined])),
  useConvex: () => ({ query: async () => undefined, mutation: async () => undefined, action: async () => undefined }),
}));
const authState = await import("../../hooks/useServerAuthSettled");
mock.module("../../hooks/useServerAuthSettled", () => ({ ...authState, useServerAuthSettled: () => true, useServerIdentityLost: () => false }));
const realNav = await import("next/navigation");
let search = "";
mock.module("next/navigation", () => ({ ...realNav, useRouter: () => ({ push() {}, replace(u: string) { search = u.split("?")[1] ?? ""; } }), useSearchParams: () => new URLSearchParams(search) }));

const { useInboxStore } = await import("../../store/inboxStore");
const { syncMetaKey } = await import("../../hooks/syncMetaKeys");
const { VaultPage } = await import("./VaultPage");
const { MemoryRouter } = await import("react-router");
const Page = () => <MemoryRouter initialEntries={["/vault"]}><VaultPage /></MemoryRouter>;

const secret = (i: number) => ({ _id: `s${i}`, short_id: `sec-${i}`, name: `key-${i}`, kind: "key", status: "ready", workspace: i % 2 ? "user:u1" : "team:tA", env: [`KEY_${i}`, `KEY_${i}_B`, `KEY_${i}_C`], updated_at: 1, created_at: 1 });
const request = { _id: "r1", short_id: "sec-r1", name: "asked", kind: "key", status: "requested", workspace: "team:tA", env: ["ASKED"], requested_from_conversation: "c1", request_why: "need it", updated_at: 1, created_at: 1 };

let root: Root | null = null;
async function mount(n: number) {
  search = "";
  useInboxStore.setState((s: any) => ({
    currentUser: { ...(s.currentUser ?? {}), _id: "u1", name: "Ada", active_team_id: "tA" },
    teams: [{ _id: "tA", name: "Alpha" }],
    clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}), active_team_id: "tA" } },
    secrets: Object.fromEntries([request, ...Array.from({ length: n }, (_, i) => secret(i))].map((r) => [r._id, r])),
    pending: {},
    syncMeta: { ...(s.syncMeta ?? {}), [syncMetaKey("secrets", "viewer")]: { backfilledAt: 1 } },
  }));
  root = createRoot(document.getElementById("root")!);
  await act(async () => root!.render(<Page />));
  await act(async () => {});
}
const rerender = () => act(async () => root!.render(<Page />));
let muts = 0;
async function measure(fn: () => Promise<void>) {
  reads = [];
  muts = 0;
  const mo = new W.MutationObserver((l: unknown[]) => (muts += l.length));
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  await fn();
  await new Promise((r) => setTimeout(r, 0));
  mo.disconnect();
  const r = reads as string[] & { muts?: number };
  r.muts = muts;
  reads = [];
  return r;
}
const click = (sel: string) => act(async () => { (document.querySelector(sel) as HTMLElement).click(); });
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = null; });
afterAll(() => closeDomWindow(dom));


// Opening and closing an entry at a medium width (the detail takes 440px
// beside the list, so the rows switch to the narrow grid and back). Each
// count is taken from the click until the page has settled.
async function openAndClose(n: number) {
  WIDTH = 1000;
  await mount(n);
  const open = await measure(async () => { await click("[data-vault-row='key-3']"); await rerender(); });
  expect(document.querySelector("[data-vault-detail='sec-3']")).not.toBeNull();
  const close = await measure(async () => { search = ""; await rerender(); });
  expect(document.querySelector("[data-vault-detail]")).toBeNull();
  await act(async () => root!.unmount());
  root = null;
  return { open: { layoutReads: open.length, domMutations: open.muts! }, close: { layoutReads: close.length, domMutations: close.muts! } };
}

test("opening and closing a Vault entry costs the same at 400 entries as at 50", async () => {
  const small = await openAndClose(50);
  const big = await openAndClose(400);
  console.log(JSON.stringify({ "50 entries": small, "400 entries": big }));
  // A click's work may not grow with the rows the list holds: every extra row
  // it rewrites or measures is page-wide layout the browser does before the
  // click shows anything. A little slack for counts that are not per-row.
  const SLACK = 20;
  const growth = {
    "open: DOM mutations": big.open.domMutations - small.open.domMutations,
    "open: layout reads": big.open.layoutReads - small.open.layoutReads,
    "close: DOM mutations": big.close.domMutations - small.close.domMutations,
    "close: layout reads": big.close.layoutReads - small.close.layoutReads,
  };
  expect(Object.entries(growth).filter(([, extra]) => extra > SLACK)).toEqual([]);
}, 60_000);
