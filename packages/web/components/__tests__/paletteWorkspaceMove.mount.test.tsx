import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { getFunctionName } from "convex/server";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// Moving a session into a team shares it with that team, so the command menu's
// Move to workspace asks first; the move to Personal takes access away and does
// not, unless the team keeps changes the session made.
// Run: bun test components/__tests__/paletteWorkspaceMove.mount.test.tsx

const NO_CHANGES: unknown[] = [];
const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQueries: (asked: Record<string, { query: any }>) => Object.fromEntries(Object.entries(asked).map(([k, q]) => [k, getFunctionName(q.query) === "codeChanges:forConversation" ? NO_CHANGES : undefined])),
  useQuery: () => undefined,
  useMutation: () => async () => {},
  useAction: () => async () => {},
  useConvex: () => ({ query: async () => null, mutation: async () => {}, action: async () => null }),
}));
w.HTMLElement.prototype.scrollIntoView = () => {};
// react-dom took its no-input-event path (it loaded in the preload, before a DOM), which calls these on focus.
w.HTMLElement.prototype.attachEvent = () => {};
w.HTMLElement.prototype.detachEvent = () => {};

const { useInboxStore } = await import("../../store/inboxStore");
const { ShortcutProvider } = await import("../../shortcuts");
const { CommandPalette } = await import("../CommandPalette");

const TEAM = "kn700000000000000000000000000001";
const ID = "jx700000000000000000000000000009";
const realMove = useInboxStore.getState().moveSessionToWorkspace;
let moved: unknown[][];
let root: any;
let container: any;

beforeEach(async () => {
  moved = [];
  useInboxStore.setState({
    currentUser: { _id: "u-me" }, teams: [{ _id: TEAM, name: "Acme" }], clientState: { ui: {} },
    moveSessionToWorkspace: (...args: unknown[]) => void moved.push(args),
  } as any);
  container = w.document.createElement("div");
  w.document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><ShortcutProvider><CommandPalette /></ShortcutProvider></MemoryRouter>); });
});
afterEach(async () => {
  await act(async () => { useInboxStore.getState().closePalette(); });
  await act(async () => root.unmount());
  container.remove();
});
afterAll(() => {
  useInboxStore.setState({ moveSessionToWorkspace: realMove } as any);
  mock.module("convex/react", () => realConvexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const open = (session: Record<string, unknown>) => act(async () => {
  useInboxStore.getState().openPalette({ targets: [{ _id: ID, title: "Private notes", user_id: "u-me", ...session }], targetType: "session", mode: "session_workspace" });
});
const press = (el: any) => act(async () => { el.click(); });
const row = (name: string) => [...container.querySelectorAll("button")].find((b: any) => b.textContent.trim().startsWith(name));
const q = (sel: string) => w.document.querySelector(sel);

test("a team asks first: cancel moves nothing, confirm moves it once", async () => {
  await open({ is_private: true });
  await press(row("Acme"));
  expect(moved).toEqual([]);
  expect(q("[data-switch-review]").textContent).toContain("Private notes");
  expect(q("[data-switch-review]").textContent).toContain("Everyone in Acme");
  await press(q("[data-switch-cancel]"));
  expect(q("[data-switch-review]")).toBeNull();
  expect(moved).toEqual([]);

  await press(row("Acme"));
  await press(q("[data-switch-confirm]"));
  expect(moved).toEqual([[ID, TEAM]]);
  expect(useInboxStore.getState().palette.open).toBe(false);
});

test("Personal is one press", async () => {
  await open({ is_private: false, team_id: TEAM });
  await press(row("Personal"));
  for (let i = 0; i < 60 && !moved.length; i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  expect(q("[data-switch-review]")).toBeNull();
  expect(moved).toEqual([[ID, null]]);
});
