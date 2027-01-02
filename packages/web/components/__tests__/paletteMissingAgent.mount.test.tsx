import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// The palette offers a session no agent its machine lacks: not in a verb's list, not in the root's direct rows.
// Run: bun test components/__tests__/paletteMissingAgent.mount.test.tsx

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

test("hand off, fork and switch leave out an agent the session's machine lacks", async () => {
  const session = { _id: "a", title: "Export", agent_type: "claude_code", message_count: 0, owner_device_id: "mini", updated_at: 1 };
  const shown = async (agent_clis: string[] | undefined, open: object) => {
    declareViewNav("gesture");
    useInboxStore.setState({
      currentUser: { _id: "me", pinned_agents: ["claude", "codex", "antigravity"] }, viewingDismissedId: null, currentSessionId: "a", sessions: { a: session },
      machineRoster: [{ device_id: "mini", label: "Mac Mini", platform: "darwin", online: true, agent_clis }],
    } as any);
    useInboxStore.getState().openPalette({ targets: [session], targetType: "session", ...open } as any);
    const container = w.document.createElement("div");
    w.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(<MemoryRouter><ShortcutProvider><CommandPalette /></ShortcutProvider></MemoryRouter>); });
    const text = w.document.body.textContent!;
    await act(async () => { root.unmount(); });
    container.remove();
    return text;
  };
  for (const mode of ["agent_handoff", "agent_fork", "agent_switch"]) {
    const lacking = await shown(["claude", "codex"], { mode });
    expect(lacking).toContain("Codex");
    expect(lacking).not.toContain("Antigravity");
    expect(await shown(undefined, { mode })).toContain("Antigravity");
  }
  expect(await shown(["claude", "codex"], { initialQuery: "antigravity" })).not.toContain("Antigravity");
  expect(await shown(undefined, { initialQuery: "antigravity" })).toContain("Antigravity");
}, 60_000);
