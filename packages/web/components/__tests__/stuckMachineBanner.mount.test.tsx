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
const { settingsDataKey } = await import("../../lib/settingsData");
const { MemoryRouter } = await import("react-router");
const { SessionListPanel } = await import("../GlobalSessionPanel");

const VIEWER = "viewer";
const accounts = (devices: object[]) => ({
  currentUser: { _id: VIEWER } as any,
  settingsData: { [settingsDataKey("accountProfiles", VIEWER)!]: { value: { devices } } } as any,
});
const machine = (label: string, account: string, deviceId = label) => {
  const now = Date.now();
  return {
    label, device_id: deviceId, online: true, is_remote: false, fleet_store: true,
    launch_profile: "current", active_email: "current@example.com",
    profiles: ["current", account].map((name) => ({
      name, email: name + "@example.com",
      usage: { fetched_at: now, weekly: { percent: name === "current" ? 100 : 30, resets_at: now + 3600000 } },
    })),
  };
};

test("stuck machine lanes appear inside the inbox banner with Move and reviewed Finish actions, and never double-count", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const oldMac: any = { device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin", last_seen: now - 5 * HOUR, is_remote: false, local_project_roots: [], online: false };
  const newMac: any = { device_id: "new-mac", label: "new-mac", display_name: "MacBook Pro", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: [], online: true };
  const waitingRow = (id: string, hours: number): any => ({
    _id: id, title: `Waiting ${id}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - hours * HOUR, agent_status: "stopped", last_heartbeat: now - hours * HOUR - HOUR,
    has_pending: true, pending_since: now - hours * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - hours * HOUR - HOUR,
  });
  const s1 = waitingRow("w1".padEnd(32, "0"), 5);
  const s2 = waitingRow("w2".padEnd(32, "0"), 2);
  const moved: Array<{ convId: string; toDeviceId: string }> = [];
  const killed: string[][] = [];
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [oldMac, newMac],
    settingsData: { [settingsDataKey("devices", VIEWER)!]: { value: [oldMac, newMac] } } as any,
    sessions: { [s1._id]: s1, [s2._id]: s2 } as any,
    moveSessionToDevice: (async (_req: string, convId: string, toDeviceId: string) => { moved.push({ convId, toDeviceId }); }) as any,
    killSession: ((id: string) => { killed.push([id]); }) as any,
    killSessions: ((ids: string[]) => { killed.push(ids); }) as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    const pill = host.querySelector("[data-blocked-pill]")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("2");
    expect(host.textContent).toContain("Studio Mac");
    expect(host.textContent).toContain("Offline");
    expect(host.textContent).not.toContain("isn't delivering");
    expect(host.textContent).toContain("Move to");
    expect(host.textContent).toContain("MacBook Pro");

    const showBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Show list"))!;
    await act(async () => showBtn.click());
    expect(host.textContent).toContain("Waiting w1");
    expect(host.textContent).toContain("Waiting w2");
    const checkboxes = [...host.querySelectorAll<HTMLInputElement>("[data-stuck-machine-lane] input[type=checkbox]")];
    await act(async () => checkboxes[2].click());
    const moveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Move 1")!;
    expect(moveBtn).toBeDefined();
    await act(async () => moveBtn.click());
    expect(moved).toEqual([{ convId: s1._id, toDeviceId: "new-mac" }]);

    const killBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Finish 1")!;
    await act(async () => killBtn.click());
    expect(killed).toEqual([]);
    const dialog = document.querySelector("[role=alertdialog], [role=dialog]");
    expect(dialog?.textContent).toContain("Messages dropped");
    const confirmKill = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => /Done|Kill|Stop|Continue/i.test(b.textContent ?? "") && !/Cancel|Keep/i.test(b.textContent ?? ""))!;
    expect(confirmKill).toBeDefined();
    await act(async () => {
      confirmKill.click();
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(killed).toEqual([[s1._id]]);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("multi-day machine waits stay tucked behind the header pill until clicked", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const oldMac: any = { device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin", last_seen: now - 72 * HOUR, is_remote: false, local_project_roots: [], online: false };
  const staleWait: any = {
    _id: "stale".padEnd(32, "0"), title: "Ancient session", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true,
    updated_at: now - 72 * HOUR, agent_status: "stopped", last_heartbeat: now - 73 * HOUR,
    has_pending: true, pending_since: now - 72 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 73 * HOUR,
  };
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [oldMac],
    settingsData: { [settingsDataKey("devices", VIEWER)!]: { value: [oldMac] } } as any,
    sessions: { [staleWait._id]: staleWait } as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    const pill = host.querySelector<HTMLButtonElement>("[data-blocked-pill]")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("1");
    expect(host.querySelector("[data-blocked-banner]")).toBeNull();
    await act(async () => pill.click());
    expect(host.querySelector("[data-blocked-banner]")).not.toBeNull();
    expect(host.textContent).toContain("Studio Mac");
    expect(host.textContent).toContain("Offline");
    await act(async () => pill.click());
    expect(host.querySelector("[data-blocked-banner]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("single local machine avoids duplicate Finish buttons, never shows Move 0, and keeps new arrivals selected", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const localMac: any = { device_id: "local-mac", label: "local-mac", display_name: "Main Mac", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: ["/repo"], online: true };
  const healthyCloud: any = { device_id: "worker-1", label: "worker-1", display_name: "Worker 1", platform: "linux", last_seen: now, is_remote: true, local_project_roots: ["/home/u/repo"], online: true };
  const waitingRow = (id: string, hours: number): any => ({
    _id: id, title: `Waiting ${id}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "local-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - hours * HOUR, agent_status: "stopped", last_heartbeat: now - hours * HOUR - HOUR,
    has_pending: true, pending_since: now - hours * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - hours * HOUR - HOUR,
  });
  const s1 = waitingRow("a1".padEnd(32, "0"), 3);
  const s2 = waitingRow("a2".padEnd(32, "0"), 2);
  const s3 = waitingRow("a3".padEnd(32, "0"), 1);
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    localDeviceId: "local-mac",
    machineRoster: [localMac, healthyCloud],
    settingsData: { [settingsDataKey("devices", VIEWER)!]: { value: [localMac, healthyCloud] } } as any,
    sessions: { [s1._id]: s1, [s2._id]: s2 } as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    // An online machine's waits show once the pill is pressed.
    await act(async () => host.querySelector<HTMLButtonElement>("[data-blocked-pill]")!.click());
    const showBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Show list"))!;
    await act(async () => showBtn.click());
    const killBtns = [...host.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Finish 2");
    expect(killBtns).toHaveLength(1);
    const selectAll = host.querySelector<HTMLInputElement>("[data-stuck-machine-lane] input[type=checkbox]")!;
    await act(async () => selectAll.click());
    expect(host.textContent).not.toContain("Move 0");
    await act(async () => selectAll.click());
    const cbs = [...host.querySelectorAll<HTMLInputElement>("[data-stuck-machine-lane] input[type=checkbox]")];
    await act(async () => cbs[2].click());
    await act(async () => {
      useInboxStore.setState({ sessions: { [s1._id]: s1, [s3._id]: s3 } as any });
    });
    expect(host.textContent).toContain("2 of 2");
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("mixed context-full + stuck-machine banner keeps Compact CTA and avoids stuck machines as Move default", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const macA: any = { device_id: "mac-a", label: "mac-a", display_name: "Mac A", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: ["/repo"], online: true };
  const workerStuck: any = { device_id: "worker-stuck", label: "worker-stuck", display_name: "Stuck Worker", platform: "linux", last_seen: now, is_remote: true, local_project_roots: ["/home/u/repo"], online: true };
  const workerHealthy: any = { device_id: "worker-ok", label: "worker-ok", display_name: "Healthy Worker", platform: "linux", last_seen: now, is_remote: true, local_project_roots: ["/home/u/repo"], online: true };
  const ctxFull: any = {
    _id: "cf".padEnd(32, "0"), title: "Full context session", status: "active", agent_type: "claude_code", message_count: 40,
    owner_device_id: "mac-a", user_id: VIEWER, owned_by_me: true, pending_api_error: true, pending_api_error_kind: "context", pending_api_error_at: now - 300_000,
    updated_at: now - 300_000,
  };
  const waitA: any = {
    _id: "wa".padEnd(32, "0"), title: "Wait on A", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "mac-a", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - 2 * HOUR, agent_status: "stopped", last_heartbeat: now - 3 * HOUR,
    has_pending: true, pending_since: now - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 3 * HOUR,
  };
  const waitStuck: any = {
    _id: "ws".padEnd(32, "0"), title: "Wait on stuck worker", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "worker-stuck", user_id: VIEWER, owned_by_me: true, project_path: "/home/u/repo",
    updated_at: now - HOUR, agent_status: "stopped", last_heartbeat: now - 2 * HOUR,
    has_pending: true, pending_since: now - HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 2 * HOUR,
  };
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [macA, workerStuck, workerHealthy],
    settingsData: { [settingsDataKey("devices", VIEWER)!]: { value: [macA, workerStuck, workerHealthy] } } as any,
    sessions: { [ctxFull._id]: ctxFull, [waitA._id]: waitA, [waitStuck._id]: waitStuck } as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    // An online machine's waits show once the pill is pressed.
    await act(async () => host.querySelector<HTMLButtonElement>("[data-blocked-pill]")!.click());
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Compact 1")).toBe(true);
    const macALane = host.querySelector("[data-stuck-machine-lane='mac-a']")!;
    await act(async () => (macALane.querySelector("button[aria-expanded]") as HTMLButtonElement).click());
    expect(macALane.textContent).toContain("Healthy Worker");
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("work codecast brings back by itself never opens the banner, and the pill still leads to it", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const mac: any = { device_id: "mac", label: "mac", display_name: "Main Mac", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: ["/repo"], online: true };
  const base = { status: "active", agent_type: "claude_code", message_count: 8, owner_device_id: "mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo" };
  const waiting: any = {
    ...base, _id: "wq".padEnd(32, "0"), title: "Queued on the Mac",
    updated_at: now - HOUR, agent_status: "stopped", last_heartbeat: now - 2 * HOUR,
    has_pending: true, pending_since: now - HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 2 * HOUR,
  };
  const parked = (id: string): any => ({
    ...base, _id: id.padEnd(32, "0"), title: `Parked ${id}`, updated_at: now - 60_000,
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 60_000,
  });
  const rows = [waiting, parked("p1"), parked("p2")];
  const known = accounts([{ ...machine("Main Mac", "spare", "mac"), auto_switch: true, ask_first: false }]);
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: known.currentUser,
    machineRoster: [mac],
    settingsData: { ...known.settingsData, [settingsDataKey("devices", VIEWER)!]: { value: [mac] } } as any,
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])) as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    expect(host.querySelector("[data-blocked-banner]")).toBeNull();
    const pill = host.querySelector<HTMLButtonElement>("[data-blocked-pill]")!;
    expect(pill.textContent).toContain("3");
    await act(async () => pill.click());
    expect(host.querySelector("[data-blocked-banner]")).not.toBeNull();
    expect(host.querySelector("[data-stuck-machine-lane='mac']")).not.toBeNull();
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 2")).toBe(true);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("moving waiting sessions to a teammate's machine never defaults there and requires the team move review", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const oldMac: any = { device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin", last_seen: now - 3 * HOUR, is_remote: false, local_project_roots: [], online: false };
  const teamBox: any = { device_id: "team-mac", label: "team-mac", display_name: "Jason Mac", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: ["/repo"], online: true, runner_name: "Jason Benn" };
  const s1: any = {
    _id: "tm".padEnd(32, "0"), title: "Team handoff test", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - 2 * HOUR, agent_status: "stopped", last_heartbeat: now - 3 * HOUR,
    has_pending: true, pending_since: now - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 3 * HOUR,
  };
  const moved: Array<{ convId: string; toDeviceId: string }> = [];
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [oldMac],
    settingsData: {
      [settingsDataKey("devices", VIEWER)!]: { value: [oldMac] },
      [settingsDataKey("agentBoxes", VIEWER)!]: { value: [teamBox] },
    } as any,
    sessions: { [s1._id]: s1 } as any,
    moveSessionToDevice: (async (_req: string, convId: string, toDeviceId: string) => { moved.push({ convId, toDeviceId }); }) as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    const pickerTrigger = host.querySelector<HTMLButtonElement>("button[aria-label='Move sessions to machine']")!;
    expect(pickerTrigger.textContent).toContain("Move to…");
    await act(async () => pickerTrigger.click());
    const teamBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Jason Mac"))!;
    expect(teamBtn).toBeDefined();
    await act(async () => teamBtn.click());
    const moveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Move 1")!;
    await act(async () => moveBtn.click());
    expect(moved).toEqual([]);
    const dialog = document.querySelector("[role=alertdialog], [role=dialog]");
    expect(dialog?.textContent).toContain("Continue on Jason Mac");
    expect(dialog?.textContent).toContain("Jason's account");
    const confirmBtn = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("Continue there"))!;
    await act(async () => confirmBtn.click());
    expect(moved).toEqual([{ convId: s1._id, toDeviceId: "team-mac" }]);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("moving a cloud-host session to a team bot agent box warns that team admins can read it and routes through reassign", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const cloudBox: any = {
    device_id: "my-cloud", label: "my-cloud", display_name: "My Cloud Box", platform: "linux",
    last_seen: now - 3 * HOUR, is_remote: true, local_project_roots: [], online: false,
  };
  const aiveryBox: any = {
    device_id: "bot-aivery", label: "aivery", display_name: "Aivery", platform: "linux",
    last_seen: now, is_remote: false, local_project_roots: ["/repo"], online: true,
    bot_name: "Aivery", runner_name: "Aivery",
  };
  const s1: any = {
    _id: "cb".padEnd(32, "0"), title: "Cloud session waiting", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "my-cloud", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - 2 * HOUR, agent_status: "stopped", last_heartbeat: now - 3 * HOUR,
    has_pending: true, pending_since: now - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 3 * HOUR,
  };
  const moved: Array<{ convId: string; toDeviceId: string }> = [];
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [cloudBox],
    settingsData: {
      [settingsDataKey("devices", VIEWER)!]: { value: [cloudBox] },
      [settingsDataKey("agentBoxes", VIEWER)!]: { value: [aiveryBox] },
    } as any,
    sessions: { [s1._id]: s1 } as any,
    moveSessionToDevice: (async (_req: string, convId: string, toDeviceId: string) => { moved.push({ convId, toDeviceId }); }) as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    const pickerTrigger = host.querySelector<HTMLButtonElement>("button[aria-label='Move sessions to machine']")!;
    expect(pickerTrigger.textContent).toContain("Move to…");
    await act(async () => pickerTrigger.click());
    const botBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Aivery"))!;
    expect(botBtn).toBeDefined();
    await act(async () => botBtn.click());
    const moveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Move 1")!;
    await act(async () => moveBtn.click());
    expect(moved).toEqual([]);
    const dialog = document.querySelector("[role=alertdialog], [role=dialog]");
    expect(dialog?.textContent).toContain("Continue on Aivery");
    expect(dialog?.textContent).toContain("The team's agent box");
    expect(dialog?.textContent).toContain("Team admins can read it");
    expect(dialog?.textContent).not.toContain("Aivery's account");
    expect(dialog?.textContent).not.toContain("Aivery can read it");
    const confirmBtn = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("Continue there"))!;
    await act(async () => confirmBtn.click());
    expect(moved).toEqual([{ convId: s1._id, toDeviceId: "bot-aivery" }]);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("snoozing a stuck machine never hides a new account-limit outage, and new blocks still pulse and glow", async () => {
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const oldMac: any = {
    device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin",
    last_seen: fakeNow - 2 * HOUR, is_remote: false, local_project_roots: [], online: false,
  };
  const waitingRow: any = {
    _id: "sw".padEnd(32, "0"), title: "Waiting on offline Mac", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: fakeNow - 2 * HOUR, agent_status: "stopped", last_heartbeat: fakeNow - 3 * HOUR,
    has_pending: true, pending_since: fakeNow - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: fakeNow - 3 * HOUR,
  };
  const limitRow = (prefix: string): any => ({
    _id: prefix.padEnd(32, "0"), title: `Blocked ${prefix}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: fakeNow, agent_status: "idle", last_heartbeat: fakeNow,
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: fakeNow,
  });
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [oldMac],
    settingsData: { [settingsDataKey("devices", VIEWER)!]: { value: [oldMac] } } as any,
    sessions: { [waitingRow._id]: waitingRow } as any,
    clientState: { ...before.clientState, dismissed: {} },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    expect(host.querySelector("[data-blocked-banner]")).not.toBeNull();
    const snoozeBtn = host.querySelector<HTMLButtonElement>("button[aria-label='Snooze this banner']")!;
    await act(async () => snoozeBtn.click());
    expect(host.querySelector("[data-blocked-banner]")).toBeNull();
    expect(useInboxStore.getState().clientState.dismissed?.machine_waits_banner).toBeGreaterThan(0);
    expect(useInboxStore.getState().clientState.dismissed?.blocked_sessions_banner).toBeUndefined();

    fakeNow += 10_000;
    const b1 = limitRow("b1"), b2 = limitRow("b2"), b3 = limitRow("b3");
    await act(async () => {
      useInboxStore.setState({
        sessions: { [waitingRow._id]: waitingRow, [b1._id]: b1, [b2._id]: b2, [b3._id]: b3 } as any,
      });
    });

    const banner = host.querySelector("[data-blocked-banner]")!;
    expect(banner).not.toBeNull();
    expect(banner.className).toContain("cc-blocked-banner-glow");
    const pill = host.querySelector("[data-blocked-pill]")!;
    expect(pill.className).toContain("cc-blocked-pill-pulse");
  } finally {
    Date.now = realNow;
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("snoozing a stuck machine beside one stray safety stop still opens, pulses, and glows on a new fleet limit outage", async () => {
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const oldMac: any = {
    device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin",
    last_seen: fakeNow - 2 * HOUR, is_remote: false, local_project_roots: [], online: false,
  };
  const waitingRow: any = {
    _id: "sw2".padEnd(32, "0"), title: "Waiting on offline Mac", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: fakeNow - 2 * HOUR, agent_status: "stopped", last_heartbeat: fakeNow - 3 * HOUR,
    has_pending: true, pending_since: fakeNow - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: fakeNow - 3 * HOUR,
  };
  const safetyRow: any = {
    _id: "sf1".padEnd(32, "0"), title: "Stray safety stop", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: fakeNow - HOUR, agent_status: "idle", last_heartbeat: fakeNow,
    pending_api_error: true, pending_api_error_kind: "safety", pending_api_error_at: fakeNow - HOUR,
  };
  const limitRow = (prefix: string): any => ({
    _id: prefix.padEnd(32, "0"), title: `Blocked ${prefix}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: fakeNow, agent_status: "idle", last_heartbeat: fakeNow,
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: fakeNow,
  });
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [oldMac],
    settingsData: { [settingsDataKey("devices", VIEWER)!]: { value: [oldMac] } } as any,
    sessions: { [waitingRow._id]: waitingRow, [safetyRow._id]: safetyRow } as any,
    clientState: { ...before.clientState, dismissed: {} },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    expect(host.querySelector("[data-blocked-banner]")).not.toBeNull();
    const snoozeBtn = host.querySelector<HTMLButtonElement>("button[aria-label='Snooze this banner']")!;
    await act(async () => snoozeBtn.click());
    expect(host.querySelector("[data-blocked-banner]")).toBeNull();
    expect(useInboxStore.getState().clientState.dismissed?.machine_waits_banner).toBeGreaterThan(0);
    expect(useInboxStore.getState().clientState.dismissed?.blocked_sessions_banner).toBeUndefined();

    fakeNow += 10_000;
    const b1 = limitRow("m1"), b2 = limitRow("m2"), b3 = limitRow("m3");
    await act(async () => {
      useInboxStore.setState({
        sessions: { [waitingRow._id]: waitingRow, [safetyRow._id]: safetyRow, [b1._id]: b1, [b2._id]: b2, [b3._id]: b3 } as any,
      });
    });

    const banner = host.querySelector("[data-blocked-banner]")!;
    expect(banner).not.toBeNull();
    expect(banner.className).toContain("cc-blocked-banner-glow");
    const pill = host.querySelector("[data-blocked-pill]")!;
    expect(pill.className).toContain("cc-blocked-pill-pulse");
  } finally {
    Date.now = realNow;
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("a new machine wait starting while account blocks are open never resets unticked sessions or collapses the list", async () => {
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const activeMac: any = {
    device_id: "active-mac", label: "active-mac", display_name: "Work Mac", platform: "darwin",
    last_seen: fakeNow, is_remote: false, local_project_roots: [], online: true,
  };
  const oldMac: any = {
    device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin",
    last_seen: fakeNow - 2 * HOUR, is_remote: false, local_project_roots: [], online: false,
  };
  const limitRow = (prefix: string): any => ({
    _id: prefix.padEnd(32, "0"), title: `Limit ${prefix}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: fakeNow, agent_status: "idle", last_heartbeat: fakeNow,
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: fakeNow,
  });
  const b1 = limitRow("k1"), b2 = limitRow("k2"), b3 = limitRow("k3");
  const waitingRow: any = {
    _id: "kw".padEnd(32, "0"), title: "New machine wait", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: fakeNow - 2 * HOUR, agent_status: "stopped", last_heartbeat: fakeNow - 3 * HOUR,
    has_pending: true, pending_since: fakeNow - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: fakeNow - 3 * HOUR,
  };
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [activeMac, oldMac],
    settingsData: {
      [settingsDataKey("devices", VIEWER)!]: { value: [activeMac, oldMac] },
      ...accounts([machine("Work Mac", "ashley", "active-mac")]).settingsData,
    } as any,
    sessions: { [b1._id]: b1, [b2._id]: b2, [b3._id]: b3 } as any,
    clientState: { ...before.clientState, dismissed: {} },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 3")).toBe(true);
    const showBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Show list"))!;
    await act(async () => showBtn.click());
    const checkboxes = [...host.querySelectorAll<HTMLInputElement>("[data-blocked-banner] input[type=checkbox]")];
    await act(async () => checkboxes[1].click());
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 2")).toBe(true);

    fakeNow += 10_000;
    await act(async () => {
      useInboxStore.setState({
        sessions: { [b1._id]: b1, [b2._id]: b2, [b3._id]: b3, [waitingRow._id]: waitingRow } as any,
      });
    });

    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 2")).toBe(true);
    expect(host.textContent).toContain("Limit k1");
    expect(host.textContent).toContain("Studio Mac");
  } finally {
    Date.now = realNow;
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("sessions held for causes of their own each name it, with the press that ends it and no blame on the machine", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const mini: any = { device_id: "mini", label: "mini", display_name: "Mac Mini", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: [], online: true, agent_clis: ["claude", "codex"] };
  const held = (id: string, title: string, hours: number, pending_hold_reason: string, agent_type = "claude_code"): any => ({
    _id: id.padEnd(32, "0"), title, status: "active", agent_type, message_count: 8, pending_hold_reason,
    owner_device_id: "mini", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - hours * HOUR, agent_status: "stopped", last_heartbeat: now - hours * HOUR - HOUR,
    has_pending: true, pending_since: now - hours * HOUR, is_unresponsive: true,
  });
  const rows = [
    held("h1", "Update the signup page", 5, "antigravity is not installed on this machine; start the conversation again to send it", "antigravity"),
    held("h2", "Fix the flaky date test", 3, "Claude is signed out on this machine; sign in to send it"),
    held("h3", "Review the export job", 2, "waiting for the running turn to end"),
  ];
  useInboxStore.setState({
    clientStateInitialized: true, currentUser: { _id: VIEWER } as any, machineRoster: [mini],
    settingsData: { [settingsDataKey("devices", VIEWER)!]: { value: [mini] } } as any,
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])) as any,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    const list = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Show list"));
    if (list) await act(async () => list.click());
    const lane = host.querySelector("[data-stuck-machine-lane]")!;
    expect(host.textContent).toContain("2 blocked");
    expect(lane.textContent).toContain("Antigravity isn't installed");
    expect(lane.textContent).toContain("Claude is signed out");
    // A hold that ends by itself is the conversation's to say.
    expect(lane.textContent).not.toContain("Review the export job");
    expect(lane.textContent).not.toContain("Move to");
    expect([...lane.querySelectorAll("[data-hold-fix]")].map((b) => b.textContent)).toEqual(["Switch to Claude", "Machines"]);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("nothing the person cannot end stays in the banner, and Clear all puts the whole of it away", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const mac: any = { device_id: "mac", label: "mac", display_name: "Main Mac", platform: "darwin", last_seen: now, is_remote: false, local_project_roots: ["/repo"], online: true };
  const kept: any = { device_id: "kept", label: "kept", display_name: "Archive host", platform: "linux", last_seen: now, is_remote: true, local_project_roots: [], online: true, reserved_for: "records, until lifted" };
  const off: any = { device_id: "off", label: "off", display_name: "Old Mac", platform: "darwin", last_seen: now - 11 * HOUR, is_remote: true, local_project_roots: [], online: false };
  const base = { status: "active", agent_type: "claude_code", message_count: 8, user_id: VIEWER, owned_by_me: true, project_path: "/repo" };
  const parked = (id: string, owner_device_id: string): any => ({
    ...base, _id: id.padEnd(32, "0"), title: `Parked ${id}`, owner_device_id, updated_at: now - HOUR,
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - HOUR,
  });
  const waiting = (id: string, more: object = {}): any => ({
    ...base, _id: id.padEnd(32, "0"), title: `Waiting ${id}`, owner_device_id: "off",
    updated_at: now - 11 * HOUR, agent_status: "stopped", last_heartbeat: now - 12 * HOUR,
    has_pending: true, pending_since: now - 11 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 12 * HOUR, ...more,
  });
  // A worker its own session answers for: it rides that session's card.
  const worker = waiting("wk", { is_subagent: true, runs_in_parent: false, parent_conversation_id: "lead", owner_session_id: "lead", owned_by_me: false, owners_model: true });
  const show = (rows: any[]) => useInboxStore.setState({ sessions: Object.fromEntries(rows.map((r) => [r._id, r])) as any });
  const { isOwnedChildRow } = await import("../../store/inboxStore");
  expect(isOwnedChildRow(worker, VIEWER)).toBe(true);
  const known = accounts([machine("Main Mac", "spare", "mac"), { ...machine("Archive host", "spare", "kept"), is_remote: true }]);
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: known.currentUser,
    machineRoster: [mac, kept, off],
    settingsData: { ...known.settingsData, [settingsDataKey("devices", VIEWER)!]: { value: [mac, kept, off] } } as any,
    clientState: { ...before.clientState, dismissed: {} },
  });
  show([worker]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    // The worker is its lead's: nothing here is the person's.
    expect(host.querySelector("[data-blocked-banner]")).toBeNull();
    expect(host.querySelector("[data-blocked-pill]")).toBeNull();

    // On a machine kept for its records they are continued as on any other.
    await act(async () => show([parked("k1", "kept"), parked("k2", "kept"), worker]));
    expect(host.querySelectorAll("[data-blocked-lane]")).toHaveLength(1);

    const rows = [parked("p1", "mac"), parked("p2", "mac"), waiting("w1")];
    await act(async () => show(rows));
    expect(host.querySelectorAll("[data-blocked-lane]")).toHaveLength(1);
    expect(host.querySelector("[data-stuck-machine-lane='off']")).not.toBeNull();
    const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
    expect(button("Continue 2")).toBeDefined();
    await act(async () => button("Clear all")!.click());
    expect(host.querySelector("[data-blocked-banner]")).toBeNull();

    // New blocks bring the banner back without the machine that was cleared.
    await act(async () => show([parked("n1", "mac"), parked("n2", "mac"), waiting("w1")]));
    expect(host.querySelectorAll("[data-blocked-lane]")).toHaveLength(1);
    expect(host.querySelector("[data-stuck-machine-lane]")).toBeNull();

    // Safety stops wait for a review: beside a waiting machine, Clear leaves them listed.
    const stop = (id: string): any => ({ ...parked(id, "mac"), pending_api_error_kind: "safety" });
    await act(async () => useInboxStore.setState({ clientState: { ...before.clientState, dismissed: {} } }));
    await act(async () => show([parked("q1", "mac"), parked("q2", "mac"), stop("st1"), stop("st2"), waiting("w1")]));
    expect(button("Clear all")).toBeUndefined();
    await act(async () => button("Clear")!.click());
    expect(host.querySelector("[data-blocked-lane]")).toBeNull();
    expect(host.querySelector("[data-stuck-machine-lane]")).toBeNull();
    const left = useInboxStore.getState().sessions as any;
    expect(["q1", "q2", "st1", "st2"].map((id) => !!left[id.padEnd(32, "0")]?.pending_api_error)).toEqual([false, false, true, true]);
    expect(host.querySelector("[data-blocked-banner]")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);
