// A secret's Access section: a team admin who only uses a secret changes its
// access (the override) but is offered nothing that needs manage, such as Rotate
// or turning on Ask first; its managers get both.
// Run: cd packages/web && bun test --isolate components/secrets/accessSection.mount.test.tsx
import { afterEach, expect, mock, test } from "bun:test";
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
const { AccessSection } = await import("./AccessSection");

const now = Date.now();
const ROW = {
  _id: "s1", short_id: "sec-1", name: "payroll", kind: "key", status: "ready", workspace: "team:tA", team_id: "tA", created_at: now, updated_at: now,
  exposed: true,
  access: { team: "none", grants: [{ to: { user: "u2" }, role: "manage", name: "Ben" }, { to: { user: "u1" }, role: "use", name: "Ada" }] },
};

let root: Root;
const q = (sel: string) => document.querySelector(sel);

async function render(role: "use" | "manage") {
  useInboxStore.setState((s: any) => ({
    currentUser: { ...(s.currentUser ?? {}), _id: "u1", name: "Ada", active_team_id: "tA" },
    teams: [{ _id: "tA", name: "Alpha" }],
    teamMembers: [{ _id: "u1", name: "Ada", role: "admin", roster_team: "tA" }, { _id: "u2", name: "Ben", role: "member", roster_team: "tA" }],
    clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}), active_team_id: "tA" } },
  }));
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<AccessSection row={{ ...ROW, role } as any} onRotate={() => {}} />));
}
afterEach(async () => {
  await act(async () => root.unmount());
});

test("an admin who only uses a secret edits its access, and is offered no Rotate or Ask first", async () => {
  await render("use");
  expect(q("[data-vault-access-team] [data-vault-role]")).not.toBeNull();
  expect(q("[data-vault-exposed-rotate]")).toBeNull();
  expect(q("[data-vault-access-ask-first]")).toBeNull();
});

test("a manager is offered Rotate on an old value out, and Ask first beside the restriction", async () => {
  await render("manage");
  expect(q("[data-vault-exposed-rotate]")).not.toBeNull();
  expect(q("[data-vault-access-ask-first]")).not.toBeNull();
});
