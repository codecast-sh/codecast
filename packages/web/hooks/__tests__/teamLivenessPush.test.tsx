// ct-111992: a conversation page stalled every 2 to 3 seconds for a person
// whose inbox shows their team (replay rp-39291: DOMWebSocket.onmessage held
// the main thread 200-750 ms per push, about 130 times in one visit). In team
// scope the window keeps the team's liveness overlay open, and every heartbeat
// of any teammate's agent re-runs it. The personal overlay travels in the
// split wire form (shared/contracts/inboxSplit) since one heartbeat re-sent
// 650 kB of it; the team overlay must be held to the same standard: a push
// caused by one teammate's heartbeat carries that teammate's row, not the
// whole board again for the client to decode and apply.
//
// The check reads the subscription the real team feeder opens
// (useSyncTeamInboxSessions, mounted here) and asks the real handler, over the
// sim backend, what that subscription receives after one heartbeat on a quiet
// board.
// Run: bun test hooks/__tests__/teamLivenessPush.test.tsx
import { afterAll, describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import { convexToJson, type Value } from "convex/values";
import { livenessMapOf } from "@codecast/shared/contracts/inboxSplit";

setDefaultTimeout(300_000);

// The subscriptions the feeder opens, as the Convex client would receive them.
async function feederSubscriptions(teamId: string): Promise<Array<{ name: string; args: Record<string, unknown> }>> {
  const { JSDOM } = await import("jsdom");
  const { closeDomWindow } = await import("../../test-helpers/domGlobals");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const asked: Array<{ name: string; args: Record<string, unknown> }> = [];
  const { getFunctionName } = await import("convex/server");
  const realConvexReact = { ...(await import("convex/react")) };
  const convex = { query: () => new Promise(() => {}), connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} };
  mock.module("convex/react", () => ({
    ...realConvexReact,
    useConvex: () => convex,
    useQueries: (requests: Record<string, { query: any; args: Record<string, unknown> }>) => {
      for (const r of Object.values(requests)) asked.push({ name: getFunctionName(r.query), args: r.args });
      return Object.fromEntries(Object.keys(requests).map((k) => [k, undefined]));
    },
  }));
  try {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { useInboxStore } = await import("../../store/inboxStore");
    const { useSyncTeamInboxSessions } = await import("../useSyncTeamInboxSessions");
    useInboxStore.setState({ clientState: { ...(useInboxStore.getState() as any).clientState, ui: { inbox_scope: "team", active_team_id: teamId } } } as any);
    function Feeder() {
      useSyncTeamInboxSessions();
      return null;
    }
    const root = createRoot(document.getElementById("root")!);
    await React.act(async () => root.render(<Feeder />));
    await React.act(async () => root.unmount());
  } finally {
    mock.module("convex/react", () => realConvexReact);
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as any)[key];
    }
    closeDomWindow(dom);
  }
  return asked;
}

const bytes = (v: unknown) => JSON.stringify(convexToJson(v as Value)).length;

describe("team liveness overlay on the wire", () => {
  const realm = import("../../store/__tests__/sim/realm");
  afterAll(async () => (await realm).uninstallRealm());

  test("one teammate's heartbeat pushes that teammate's row, not the whole team board", async () => {
    const { installRealm, advance, now } = await realm;
    const { SimWorld } = await import("../../store/__tests__/sim/world");
    const { rebuildSplitPayload, seedSplitCache } = await import("../useSplitQuery");
    installRealm(7);
    // A busy team: eight people, each with a working set of sessions on the
    // board (the reporter's team showed sixteen faces).
    const w = new SimWorld({ seed: 7, rowsPerUser: 40 });
    const people = ["ada", "bo", "cy", "di", "ed", "flo", "gus", "hal"];
    w.team("banyan");
    for (const p of people) w.user(p, ["banyan"]);
    const live = w.session("bo", "live", { agentStatus: "working" });
    await w.start();
    const teamId = w.idOf("banyan");

    const subs = (await feederSubscriptions(teamId)).filter((s) => s.name === "conversations:teamSessionsLiveness");
    expect(subs.length).toBeGreaterThan(0);
    const args = subs[subs.length - 1].args;

    // A quiet board: nothing on it moved in the last hour.
    advance(60 * 60_000);
    const viewer = w.clientAs("ada");
    // What the feeder holds once its first push settles: a split push the
    // empty cache cannot vouch for, so it fetches the whole board once
    // (settleSplitPush). An unsplit subscription is its own whole result.
    const cache = new Map();
    const { split: _split, ...wholeArgs } = args as Record<string, unknown>;
    const before = await viewer.query("conversations:teamSessionsLiveness", wholeArgs);
    seedSplitCache("liveness", before, cache);
    const board = Object.keys(livenessMapOf(before) ?? {}).length;
    expect(board).toBeGreaterThan(100);

    // bo's daemon beats once: the push the viewer's open page receives.
    const managed = w.backend.db._tables.managed_sessions.find((m: any) => m.conversation_id === w.idOf(live));
    await w.backend.db.patch(managed._id, { last_heartbeat: now() });
    // The push on the wire, and the whole board the feeder rebuilds from it.
    const push = await viewer.query("conversations:teamSessionsLiveness", args);
    const whole = livenessMapOf(rebuildSplitPayload("liveness", push, cache)) ?? {};
    expect(whole[w.idOf(live)]?.last_heartbeat).toBe(now());

    const pushBytes = bytes(push);
    const boardBytes = bytes(whole);
    const rowBytes = bytes(whole[w.idOf(live)]);
    console.log(`team board ${board} rows, ${boardBytes} B; one heartbeat pushed ${pushBytes} B (${((pushBytes / boardBytes) * 100).toFixed(0)}% of the board, ${(pushBytes / rowBytes).toFixed(0)}x the row that changed)`);
    // The split form ships every row id, one hash and the rows that moved;
    // a quarter of the board leaves room for the ids and the envelope.
    expect(pushBytes).toBeLessThan(boardBytes / 4);
  });
});
