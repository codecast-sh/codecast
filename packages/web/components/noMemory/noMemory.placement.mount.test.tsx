import { dom, w, restoreGlobals } from "../__tests__/fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

// Where the No memory switch is drawn, from the real new-session view (NewSessionView) rather than its source text: beside Temporary in
// the wide layout (the host's foot, through a portal) and in the narrow one (the popup's own row), and nowhere for the hosted assistant.
// Run: bun test --isolate components/noMemory/noMemory.placement.mount.test.tsx
const realEndpoint = { ...(await import("../../lib/terminal/endpoint")) };
mock.module("../../lib/terminal/endpoint", () => ({ ...realEndpoint, getTerminalEndpoint: async () => null }));
const studio = { _id: "dev_studio", device_id: "dev-studio", display_name: "Studio Mac", label: "macOS studio.local", platform: "darwin", last_seen: 0, local_project_roots: [] };
const realMachines = { ...(await import("../../hooks/useSessionMachines")) };
mock.module("../../hooks/useSessionMachines", () => ({ ...realMachines, useSessionMachines: () => [studio] }));

import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => ({ command_id: "cmd1" });
  (client as any).query = async () => undefined;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

const STUB = "stubplacementabcdefghijklm";
async function draw(agent: string, wide: boolean) {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: { [STUB]: { _id: STUB, agent_type: agent, message_count: 0 } }, conversations: {}, currentUser: { _id: "user_placement", name: "Tester" } } as any);
  const { NewSessionView } = await import("../conversation/sessionControls");
  const foot = w.document.createElement("div");
  const below = w.document.createElement("div");
  const container = w.document.createElement("div");
  w.document.body.append(container, foot, below);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <NewSessionView conversation={{ _id: STUB } as any} slots={wide ? { foot, below } : undefined} />
      </ConvexProvider>,
    );
  });
  const where = wide ? foot : container;
  return { where, done: async () => { await act(async () => root.unmount()); container.remove(); foot.remove(); below.remove(); } };
}
const has = (el: HTMLElement, sel: string) => el.querySelector(sel) !== null;

for (const wide of [true, false]) {
  test(`${wide ? "wide" : "narrow"} layout: the switch is drawn after Temporary's, and the hosted assistant has none`, async () => {
    const shown = await draw("claude_code", wide);
    const labels = [...shown.where.querySelectorAll('[role="switch"]')].map((e) => ((e as HTMLElement).closest("[data-no-memory-switch]") ? "No memory" : (e.textContent ?? "").trim() || e.getAttribute("aria-label") || ""));
    expect(labels.at(-1)).toBe("No memory");
    expect(labels.filter((l) => l === "No memory")).toHaveLength(1);
    // Temporary's own switch is the one just before it.
    expect(labels.at(-2)).toMatch(/idle|Temporary/i);
    await shown.done();
    const hosted = await draw("codecast", wide);
    expect(has(hosted.where, "[data-no-memory-switch]")).toBe(false);
    await hosted.done();
  });
}
