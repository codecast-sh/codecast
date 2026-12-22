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
const { useInboxStore } = await import("../../store/inboxStore");
const { BlockedSessionsBanner } = await import("../GlobalSessionPanel");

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
  const previous = useInboxStore.getState().clientStateInitialized;
  useInboxStore.setState({ clientStateInitialized: true });
  const buttons = (prefix: string) => Array.from(document.querySelectorAll("button")).filter(b => b.textContent?.startsWith(prefix));
  try {
    await act(async () => root.render(
      <ConvexProvider client={client}>
        <BlockedSessionsBanner accountData={{ devices } as any} blocked={blocked as any} forced />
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
    useInboxStore.setState({ clientStateInitialized: previous });
    host.remove();
    void client.close();
  }
}, 60_000);

async function withBanner(devices: object[], blocked: object[], body: (host: HTMLElement) => Promise<void> | void) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  const { clientStateInitialized, requestAccountSwitch } = useInboxStore.getState();
  useInboxStore.setState({ clientStateInitialized: true });
  try {
    await act(async () => root.render(
      <ConvexProvider client={client}>
        <BlockedSessionsBanner accountData={{ devices } as any} blocked={blocked as any} forced />
      </ConvexProvider>,
    ));
    await body(host);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState({ clientStateInitialized, requestAccountSwitch });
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
