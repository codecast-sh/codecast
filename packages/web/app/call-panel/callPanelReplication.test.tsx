// ct-103196: the call window stalls its main thread for one to two seconds at a
// time during a live call, because it follows the WHOLE replicated store
// stream from the sync host while the stage reads only a few collections.
//
// This mounts the real /call-panel page (its pumps and stage stubbed, its
// replication real) next to a fake sync host on a real BroadcastChannel. The
// host answers the window's hello with a snapshot and then streams a busy
// account's burst of ops and line rows, which nothing on the stage draws.
//
// Contract: rows of keys the call window never reads cause no store writes
// there, while the keys the stage reads (teams, chat channels, team members)
// still arrive. Run: bun test app/call-panel/callPanelReplication.test.tsx
import { afterAll, describe, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const PRINCIPAL = "user:ct103196";
const Null = () => null;
const noop = () => {};

async function stub(path: string, overrides: Record<string, unknown>) {
  const real = { ...(await import(path)) };
  mock.module(path, () => ({ ...real, ...overrides }));
}

let dom: any;
afterAll(() => {
  if (dom) closeDomWindow(dom);
});

describe("call window replication (ct-103196)", () => {
  test("a burst of rows the stage never reads is not applied in the call window", async () => {
    const { JSDOM } = await import("jsdom");
    dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "https://local.codecast.sh/call-panel?room=r1",
      pretendToBeVisual: true,
    });
    const DOM_GLOBAL = /^(window|document|navigator|localStorage|getComputedStyle|requestAnimationFrame|cancelAnimationFrame|Node|NodeFilter|Element|Text|Range|Selection|Document\w*|MutationObserver|DOMRect\w*|HTML\w*Element|SVG\w*Element|\w*Event)$/;
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (!DOM_GLOBAL.test(key)) continue;
      Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
    }
    // Web Locks: only the host election uses it, and this window is never eligible.
    Object.defineProperty(navigator, "locks", { value: { request: () => new Promise(() => {}) }, configurable: true });
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    // Everything on the page but replication is out of scope here.
    await stub("../../lib/authPrincipal", { useAuthPrincipal: () => ({ principalId: PRINCIPAL, epoch: 1 }) });
    await stub("../../components/AuthGuard", { AuthGuard: ({ children }: any) => children });
    await stub("../../components/calls/CallPanel", { CallPanel: Null });
    await stub("../../components/TeamAvatarBar", { TeamMembersPump: Null });
    await stub("../../hooks/useEnsureDispatch", { useEnsureDispatch: noop });
    await stub("../../hooks/useChatSync", { useChatChannelsSync: () => ({}) });
    await stub("../../hooks/useSyncTeams", { useSyncTeams: () => undefined });
    await stub("../../hooks/useSyncInboxSessions", { useSyncInboxSessions: noop });
    await stub("../../hooks/useSyncDocs", { useSyncMentionDocs: noop });
    await stub("../../hooks/useCallSync", { useCallSync: noop });
    await stub("../../lib/desktop", { isVoiceHost: () => false });

    const { useInboxStore } = await import("../../store/inboxStore");
    const { replicationChannelName, stopSyncReplication } = await import("../../store/syncReplication");
    const { CACHE_SCHEMA_VERSION } = await import("../../store/idbCache");
    useInboxStore.setState({ clientStateInitialized: true } as any);

    // The fake host: answer the follower's hello with a snapshot of what the
    // main window holds, as replicationHostFor does.
    const name = replicationChannelName(PRINCIPAL);
    const shared = new BroadcastChannel(name);
    const hostId = "host-window";
    let seq = 0;
    let follower: string | null = null;
    const synced = new Promise<void>((resolve) => {
      shared.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (msg?.type !== "hello" || msg.from === hostId) return;
        follower = msg.from;
        const to = new BroadcastChannel(`${name}:to:${msg.from}`);
        to.postMessage({
          type: "snapshot",
          to: msg.from,
          from: hostId,
          hostId,
          seq,
          schemaVersion: CACHE_SCHEMA_VERSION,
          snapshotRequest: msg.snapshotRequest,
          request: msg.snapshotRequest,
          entries: {
            teams: [{ _id: "team1", name: "Team One", features: { calls: true } }],
            chatChannels: { ch1: { _id: "ch1", name: "design", team_id: "team1" } },
          },
        });
        to.close();
        resolve();
      };
    });

    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { default: CallPanelPage } = await import("./page");
    const root = createRoot(document.getElementById("root")!);
    await React.act(async () => {
      root.render(React.createElement(CallPanelPage));
    });
    await synced;
    await new Promise((r) => setTimeout(r, 50));
    expect(follower).not.toBeNull();

    // What the stage reads arrives.
    const afterSnapshot = useInboxStore.getState() as any;
    expect((afterSnapshot.chatChannels ?? {}).ch1?.name).toBe("design");

    // The busy account's burst: ops and line rows the call window never draws.
    const burst = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ _id: `${prefix}${i}`, title: `${prefix} ${i}`, payload: "x".repeat(200), updated_at: i }));
    shared.postMessage({
      type: "update",
      from: hostId,
      hostId,
      origin: hostId,
      seq: ++seq,
      updates: [
        { key: "opsEvents", upserts: burst("ev", 2000) },
        { key: "lineCards", upserts: burst("card", 2000) },
        { key: "opsReplays", upserts: burst("replay", 500) },
      ],
    });
    // A row the stage does read, in the same stream, still lands.
    shared.postMessage({
      type: "update",
      from: hostId,
      hostId,
      origin: hostId,
      seq: ++seq,
      updates: [{ key: "chatChannels", upserts: [{ _id: "ch2", name: "eng", team_id: "team1" }] }],
    });
    await new Promise((r) => setTimeout(r, 100));

    const s = useInboxStore.getState() as any;
    const applied = {
      opsEvents: Object.keys(s.opsEvents ?? {}).length,
      lineCards: Object.keys(s.lineCards ?? {}).length,
      opsReplays: Object.keys(s.opsReplays ?? {}).length,
    };
    expect((s.chatChannels ?? {}).ch2?.name).toBe("eng");
    // The miss: the call window applies every one of these rows.
    expect(applied).toEqual({ opsEvents: 0, lineCards: 0, opsReplays: 0 });

    await React.act(async () => root.unmount());
    stopSyncReplication();
    shared.close();
  }, 20000);
});
