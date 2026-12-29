import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// The palette offers the session overview only where its toggle does something.
// Run: bun test components/__tests__/paletteOverview.mount.test.tsx

const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQueries: () => ({}),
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
const { declareViewNav } = await import("../../store/viewNav");
const { ShortcutProvider } = await import("../../shortcuts");
const { CommandPalette } = await import("../CommandPalette");

afterAll(() => {
  mock.module("convex/react", () => realConvexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

test("the overview's row is offered only where the viewed session's workspace has it on", async () => {
  const offered = async (id: string) => {
    declareViewNav("gesture");
    useInboxStore.setState({
      currentUser: { _id: "me" }, viewingDismissedId: null, currentSessionId: id,
      teams: [{ _id: "on", features: { session_overview: true } }, { _id: "off", features: { session_overview: false } }],
      sessions: { a: { _id: "a", team_id: "on", updated_at: 1 }, b: { _id: "b", team_id: "off", updated_at: 1 } },
    } as any);
    useInboxStore.getState().openPalette({ initialQuery: "toggle" });
    const container = w.document.createElement("div");
    w.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(<MemoryRouter><ShortcutProvider><CommandPalette /></ShortcutProvider></MemoryRouter>); });
    const text = w.document.body.textContent!;
    await act(async () => { root.unmount(); });
    container.remove();
    expect(text).toContain("Toggle terminal");
    return text.includes("Toggle session overview");
  };
  expect(await offered("a")).toBe(true);
  expect(await offered("b")).toBe(false);
});
