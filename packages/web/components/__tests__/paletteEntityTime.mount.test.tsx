import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A task, doc or plan whose refused write took its `updated_at` still draws in
// Cmd+K: with the time it was created, or with none (ct-120056).
// Run: bun test components/__tests__/paletteEntityTime.mount.test.tsx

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
const { ShortcutProvider } = await import("../../shortcuts");
const { CommandPalette } = await import("../CommandPalette");

afterAll(() => {
  mock.module("convex/react", () => realConvexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

/** The palette's row for the only entity of `kind`, found by its title. */
async function rowText(kind: "task" | "doc" | "plan", fields: Record<string, unknown>) {
  const row = { _id: "e".repeat(32), title: "Quarterly zebra", status: "open", workspace: "user:me", ...fields };
  useInboxStore.setState({
    currentUser: { _id: "me" }, sessions: {}, sessionIndex: {}, tasks: {}, docs: {}, plans: {},
    [`${kind}s`]: { [row._id]: row },
  } as any);
  useInboxStore.getState().openPalette({ initialQuery: "quarterly zebra" });
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<MemoryRouter><ShortcutProvider><CommandPalette /></ShortcutProvider></MemoryRouter>); });
    return w.document.body.querySelector(`[data-palette-type="${kind}"]`)?.textContent ?? null;
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
}

for (const kind of ["task", "doc", "plan"] as const) {
  test(`a ${kind} without a valid time does not fail the palette`, async () => {
    expect(await rowText(kind, { updated_at: Date.now() - 2 * 3_600_000 })).toEndWith("2h ago");
    expect(await rowText(kind, { created_at: Date.now() - 3 * 3_600_000 })).toEndWith("3h ago");
    const bare = await rowText(kind, {});
    expect(bare).toContain("Quarterly zebra");
    expect(bare).not.toContain("ago");
  });
}
