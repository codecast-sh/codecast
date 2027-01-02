import { dom, w, restoreGlobals } from "../__tests__/fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

// The new-session composer's launch options, from the real view (NewSessionView): in both layouts they are menus in one row (the host's
// foot through a portal, or the docked popup's own row), and the hosted assistant has none.
// Run: bun test --isolate components/noMemory/noMemory.placement.mount.test.tsx
const realEndpoint = { ...(await import("../../lib/terminal/endpoint")) };
mock.module("../../lib/terminal/endpoint", () => ({ ...realEndpoint, getTerminalEndpoint: async () => null }));
const studio = { _id: "dev_studio", device_id: "dev-studio", display_name: "Studio Mac", label: "macOS studio.local", platform: "darwin", last_seen: 0, local_project_roots: [] };
const realMachines = { ...(await import("../../hooks/useSessionMachines")) };
mock.module("../../hooks/useSessionMachines", () => ({ ...realMachines, useSessionMachines: () => [studio] }));

import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { getFunctionName } from "convex/server";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const watched: string[] = [];
function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => ({ command_id: "cmd1" });
  (client as any).query = async () => undefined;
  (client as any).watchQuery = (ref: any) => (watched.push(getFunctionName(ref)), { onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

const STUB = "stubplacementabcdefghijklm";
async function draw(agent: string, wide: boolean, row: Record<string, unknown> = {}) {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: { [STUB]: { _id: STUB, agent_type: agent, message_count: 0, ...row } }, conversations: {}, currentUser: { _id: "user_placement", name: "Tester" } } as any);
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
  return { where, all: [container, foot, below], done: async () => { await act(async () => root.unmount()); container.remove(); foot.remove(); below.remove(); } };
}
const has = (el: HTMLElement, sel: string) => el.querySelector(sel) !== null;

const MENUS = ["[data-new-session-sharing]", "[data-new-session-context]", "[data-new-session-filing]"];
for (const wide of [true, false]) {
  const layout = wide ? "wide" : "narrow";
  test(`${layout} layout: every launch option is in a menu, none is a loose switch, and the hosted assistant has none of them`, async () => {
    const shown = await draw("claude_code", wide);
    for (const sel of MENUS) expect(has(shown.where, sel)).toBe(true);
    expect(has(shown.where, '[title="Where this session runs"]')).toBe(true);
    expect(has(shown.where, '[role="switch"]')).toBe(false);
    await shown.done();
    const hosted = await draw("codecast", wide);
    for (const sel of MENUS) expect(has(hosted.where, sel)).toBe(false);
    await hosted.done();
  });

  // The daemon gives an isolated session no recent sessions (no-memory.md NM5): no count is claimed and no feed is asked for.
  test(`${layout} layout: the session count and its feed query go with Isolated, and come back`, async () => {
    const at = async (noMemory: boolean) => {
      watched.length = 0;
      const shown = await draw("claude_code", wide, { stable_mode: "team", project_path: "/Users/me/proj", ...(noMemory ? { no_memory: true } : {}) });
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      const words = shown.where.querySelector("[data-new-session-context]")!.textContent;
      await shown.done();
      return { words, fed: watched.some((n) => n.includes("feedForCLI")) };
    };
    expect(await at(false)).toEqual({ words: "Context", fed: true });
    expect(await at(true)).toEqual({ words: "Isolated", fed: false });
    expect(await at(false)).toEqual({ words: "Context", fed: true });
  });
}
