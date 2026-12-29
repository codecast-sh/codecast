import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A conversation whose workspace has the overview off never asks for its code: a view that waits on that code to draw
// draws later, and React's `act` spins on it for good. Run: bun test components/__tests__/overviewEdge.mount.test.tsx

let loaded = 0;
mock.module("../overview/OverviewDock", () => {
  loaded++;
  return { OverviewDock: ({ conversationId }: { conversationId: string }) => <aside data-overview={conversationId} /> };
});

const { useInboxStore } = await import("../../store/inboxStore");
const { OverviewEdge } = await import("../overview/OverviewEdge");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

test("the overview's code is loaded only for a workspace that has it on", async () => {
  useInboxStore.setState({
    currentUser: { _id: "me" },
    teams: [{ _id: "on", features: { session_overview: true } }, { _id: "off", features: { session_overview: false } }],
    sessions: { a: { _id: "a", team_id: "on", updated_at: 1 }, b: { _id: "b", team_id: "off", updated_at: 1 } },
  } as any);
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  const draw = async (id: string) => {
    await act(async () => { root.render(<OverviewEdge conversationId={id} onJumpToMessage={() => {}} onWidth={() => {}} />); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    return container.querySelector("[data-overview]")?.getAttribute("data-overview") ?? null;
  };
  expect(await draw("b")).toBeNull();
  expect(loaded).toBe(0);
  expect(await draw("a")).toBe("a");
  expect(loaded).toBe(1);
  await act(async () => { root.unmount(); });
});
