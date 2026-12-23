import { afterAll, expect, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";

installModernDom("https://app.test/inbox");
const restore = replaceGlobals({ indexedDB: new IDBFactory(), IDBKeyRange });
afterAll(restore);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore, placeInboxRows } = await import("../../store/inboxStore");
const { settingsDataKey } = await import("../../lib/settingsData");
const { MemoryRouter } = await import("react-router");
const { BlockedSessionsBanner, SessionListPanel } = await import("../GlobalSessionPanel");

const VIEWER = "viewer";
const accounts = (devices: object[]) => ({
  currentUser: { _id: VIEWER } as any,
  settingsData: { [settingsDataKey("accountProfiles", VIEWER)!]: { value: { devices } } } as any,
});

test("one Continue reflects selections across machines and changing the account doesn't submit", async () => {
  const now = Date.now();
  const devices = ["Mac", "Linux"].map((label, i) => ({
    label, device_id: label, online: true, is_remote: i > 0, fleet_store: true,
    launch_profile: "current", active_email: "current@example.com",
    profiles: ["current", "ashley"].map(name => ({
      name, email: name + "@example.com",
      usage: { fetched_at: now, weekly: { percent: name === "current" ? 100 : 30, resets_at: now + 3600000 } },
    })),
  }));
  const blocked = ["Mac", "Mac", "Linux"].map((owner_device_id, i) => ({
    _id: "test" + i, title: "Session " + i, owner_device_id, agent_type: "claude_code",
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now,
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  const { clientStateInitialized, currentUser, settingsData } = useInboxStore.getState();
  useInboxStore.setState({ clientStateInitialized: true, ...accounts(devices) });
  const buttons = (prefix: string) => Array.from(document.querySelectorAll("button")).filter(b => b.textContent?.startsWith(prefix));
  try {
    await act(async () => root.render(
      <ConvexProvider client={client}>
        <BlockedSessionsBanner blocked={blocked as any} forced />
      </ConvexProvider>,
    ));
    expect(host.querySelectorAll("[data-blocked-lane]").length).toBe(2);
    expect(buttons("Continue ").map(b => b.textContent)).toEqual(["Continue 3"]);
    await act(async () => buttons("Show list")[0].click());
    await act(async () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    expect(buttons("Continue ")[0].textContent).toBe("Continue 1");
    expect(buttons("currentashley")).toHaveLength(2);
    await act(async () => buttons("currentashley")[0].click());
    await act(async () => buttons("Stay on")[0].click());
    expect(buttons("currentashley")).toHaveLength(1);
    expect(buttons("Continue ")[0].textContent).toBe("Continue 1");
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState({ clientStateInitialized, currentUser, settingsData });
    host.remove();
    void client.close();
  }
}, 60_000);

async function withBanner(devices: object[], blocked: object[], body: (host: HTMLElement) => Promise<void> | void) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  const { clientStateInitialized, requestAccountSwitch, currentUser, settingsData } = useInboxStore.getState();
  useInboxStore.setState({ clientStateInitialized: true, ...accounts(devices) });
  try {
    await act(async () => root.render(
      <ConvexProvider client={client}>
        <BlockedSessionsBanner blocked={blocked as any} forced />
      </ConvexProvider>,
    ));
    await body(host);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState({ clientStateInitialized, requestAccountSwitch, currentUser, settingsData });
    host.remove();
    void client.close();
  }
}

const parked = (id: string, device: string, extra: object = {}) => ({
  _id: id, title: id, owner_device_id: device, agent_type: "claude_code",
  pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: Date.now(), ...extra,
});
const machine = (label: string, account: string) => {
  const now = Date.now();
  return {
    label, device_id: label, online: true, is_remote: false, fleet_store: true,
    launch_profile: "current", active_email: "current@example.com",
    profiles: ["current", account].map((name) => ({
      name, email: name + "@example.com",
      usage: { fetched_at: now, weekly: { percent: name === "current" ? 100 : 30, resets_at: now + 3600000 } },
    })),
  };
};

test("with only in-process workers blocked, Continue offers no dismissal it cannot perform", async () => {
  const workers = [0, 1].map((i) => parked("worker" + i, "Mac", { session_id: "agent-" + i }));
  await withBanner([machine("Mac", "ashley")], workers, (host) => {
    const labels = Array.from(host.querySelectorAll("button")).map((b) => b.textContent);
    expect(labels).toContain("Continue");
    expect(labels.filter((l) => l?.includes("dismiss") || l?.includes("Continue 0"))).toEqual([]);
  });
}, 60_000);

test("pressing Continue sends each machine's sessions to the account chosen for that machine", async () => {
  await withBanner([machine("Mac", "ashley"), machine("Linux", "bea")], [parked("m1", "Mac"), parked("m2", "Mac"), parked("l1", "Linux")], async (host) => {
    const sent: any[] = [];
    useInboxStore.setState({ requestAccountSwitch: (async (_id: string, args: any) => { sent.push(args); return { conversations: args.conversation_ids.length, command_ids: ["c"], unreachable: 0 }; }) as any });
    const press = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Continue 3")!;
    await act(async () => press.click());
    expect(sent.map((a) => [a.email, a.conversation_ids]).sort()).toEqual([["ashley@example.com", ["m1", "m2"]], ["bea@example.com", ["l1"]]]);
  });
}, 60_000);

test("sessions still queued when their continue stamp expires read as working everywhere, not blocked", async () => {
  const now = Date.now();
  const ids = ["one", "two"].map((tag) => tag.padEnd(32, "0"));
  const before = useInboxStore.getState();
  useInboxStore.setState({
    clientStateInitialized: true,
    ...accounts([{ ...machine("Mac", "ashley"), waiting_for_restart: ids, waiting_seen_at: now }]),
    sessions: Object.fromEntries(ids.map((id) => [id, parked(id, "Mac", {
      session_id: "s-" + id, user_id: VIEWER, owned_by_me: true, status: "active",
      started_at: now - 600_000, updated_at: now, message_count: 5, is_idle: true,
    })])) as any,
    blockedReviveRequestedAt: Object.fromEntries(ids.map((id) => [id, now])),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  // Every state the page passes through, not only the last one.
  const drawn: string[] = [];
  const watch = new MutationObserver(() => drawn.push(host.textContent ?? ""));
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    expect(host.textContent).not.toContain("waiting to restart");
    watch.observe(host, { childList: true, subtree: true, characterData: true });
    await act(async () => useInboxStore.setState({ blockedReviveRequestedAt: Object.fromEntries(ids.map((id) => [id, now - 600_000])) }));
    expect(host.textContent).toContain("2 sessions waiting to restart");
    // The banner, the section and the cards' badges answer alike.
    expect(drawn.filter((text) => /blocked on usage|Needs You|limit/.test(text))).toEqual([]);
    expect(host.textContent).toContain("Working (2)");
    const placed = () => placeInboxRows(useInboxStore.getState(), { scope: "mine" });
    expect([placed().needsInput.length, placed().working.length]).toEqual([0, 2]);
    // A machine silent for two minutes no longer vouches for its queue, though the server still calls it online.
    await act(async () => useInboxStore.setState(accounts([{ ...machine("Mac", "ashley"), waiting_for_restart: ids, waiting_seen_at: now - 121_000 }])));
    expect(host.textContent).not.toContain("waiting to restart");
    expect(host.textContent).toContain("Needs You (2)");
    // The same rows with an empty queue are blocked, so the check above can fail.
    await act(async () => useInboxStore.setState(accounts([machine("Mac", "ashley")])));
    expect(host.textContent).not.toContain("waiting to restart");
    expect(host.textContent).toContain("blocked on usage");
    expect(host.textContent).toContain("Needs You (2)");
    expect(host.textContent).toContain("limit");
    expect(placed().needsInput.length).toBe(2);
  } finally {
    watch.disconnect();
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("Continue with every row ticked leaves a trigger's pinned run and takes its painted continue back", async () => {
  await withBanner([machine("Mac", "ashley")], [parked("free", "Mac"), parked("held", "Mac")], async (host) => {
    const sent: any[] = [];
    const taken: string[] = [];
    const { removeOptimisticMessage } = useInboxStore.getState();
    useInboxStore.setState({
      requestAccountSwitch: (async (_id: string, args: any) => {
        sent.push(args);
        return { conversations: 1, command_ids: ["c"], unreachable: 0, left_pinned: 1, left_pinned_ids: ["held"] };
      }) as any,
      removeOptimisticMessage: ((id: string) => { taken.push(id); }) as any,
    });
    try {
      await act(async () => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Continue 2")!.click());
      expect(sent.map((a) => a.leave_pinned)).toEqual([true]);
      expect(taken).toEqual(["held"]);
    } finally {
      useInboxStore.setState({ removeOptimisticMessage });
    }
  });
}, 60_000);

test("a row the person picked, or the only one there is, is named by the press and may move", async () => {
  for (const rows of [["one", "two"], ["alone"]]) {
    await withBanner([machine("Mac", "ashley")], rows.map((id) => parked(id, "Mac")), async (host) => {
      const sent: any[] = [];
      useInboxStore.setState({ requestAccountSwitch: (async (_id: string, args: any) => { sent.push(args); return { conversations: 1, command_ids: ["c"], unreachable: 0 }; }) as any });
      const button = (label: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.startsWith(label))!;
      if (rows.length > 1) {
        await act(async () => button("Show list").click());
        await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="Include this session in the restart"]')!.click());
      }
      await act(async () => button("Continue").click());
      expect(sent).toHaveLength(1);
      expect(sent[0].conversation_ids).toHaveLength(1);
      expect(sent[0].leave_pinned).toBeUndefined();
    });
  }
}, 60_000);
