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
      usage: { fetched_at: now, session: { percent: name === "current" ? 81 : 0, resets_at: name === "current" ? now - 1000 : now + 3600000 }, weekly: { percent: name === "current" ? 100 : 30, resets_at: now + 3600000 } },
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
    const lane = host.querySelector("[data-blocked-lane]")!;
    expect(lane.textContent).toContain("5h 0%");
    expect(lane.textContent).toContain("Week 30%");
    expect(buttons("Continue ").map(b => b.textContent)).toEqual(["Continue 3"]);
    await act(async () => buttons("Show list")[0].click());
    await act(async () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    expect(buttons("Continue ")[0].textContent).toBe("Continue 1");
    expect(buttons("currentashley")).toHaveLength(2);
    await act(async () => buttons("currentashley")[0].click());
    await act(async () => buttons("Stay on")[0].click());
    expect(buttons("currentashley")).toHaveLength(1);
    expect(lane.textContent).toContain("Week 100%");
    expect(lane.textContent).not.toContain("81%");
    expect(lane.textContent).not.toContain("5h 0%");
    expect(buttons("Continue ")[0].textContent).toBe("Continue 1");
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState({ clientStateInitialized, currentUser, settingsData });
    host.remove();
    void client.close();
  }
}, 60_000);

async function withBanner(devices: object[], blocked: object[], body: (host: HTMLElement) => Promise<void> | void, forced = true) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  const { clientStateInitialized, requestAccountSwitch, currentUser, settingsData } = useInboxStore.getState();
  useInboxStore.setState({ clientStateInitialized: true, ...accounts(devices) });
  try {
    await act(async () => root.render(
      <ConvexProvider client={client}>
        <BlockedSessionsBanner blocked={blocked as any} forced={forced} />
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

test("a recommended switch asks only for an account its machine can still use, and offers no staying on a refused one", async () => {
  const MIN = 60_000;
  const now = Date.now();
  const asking = (spareReadMinutesAgo: number, refused = true) => {
    const mac = machine("Mac", "spare");
    const [current, spare] = mac.profiles;
    return {
      ...mac, auto_switch: true, ask_first: true,
      profiles: [current, { ...spare, usage: { ...spare.usage, fetched_at: now - spareReadMinutesAgo * MIN } }],
      auto_switch_state: {
        ...(refused ? { exhausted_at: now - 5 * MIN } : {}),
        last_decision: { at: now - 6 * MIN, kind: "propose", from_email: "current@example.com", target_name: "spare", target_email: "spare@example.com", target_percent: 30, parked_count: 1 },
      },
    };
  };
  const button = (host: HTMLElement, label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label));

  // Read before recovery was refused by every account: nothing to recommend, so one session opens no banner.
  await withBanner([asking(20)], [parked("m1", "Mac")], (host) => { expect(host.querySelector("[data-blocked-banner]")).toBeNull(); }, false);
  await withBanner([asking(20)], [parked("m1", "Mac")], (host) => {
    expect(host.querySelector("[data-blocked-lane=wait]")).not.toBeNull();
    expect(host.textContent).not.toContain("Switch accounts?");
  });

  // Read since, with room: it is asked for, and the account that refused is not one to stay on.
  await withBanner([asking(0)], [parked("m1", "Mac")], async (host) => {
    expect(host.textContent).toContain("Switch accounts?");
    expect(button(host, "stay on")).toBeUndefined();
    const sent: any[] = [];
    useInboxStore.setState({ requestAccountSwitch: (async (_id: string, args: any) => { sent.push(args); return { conversations: 1, command_ids: ["c"], unreachable: 0 }; }) as any });
    await act(async () => button(host, "Continue 1")!.click());
    expect(sent.map((a) => a.email)).toEqual(["spare@example.com"]);
  }, false);

  // Nothing stopped on the Mac that asks: its switch would not bring the host's session back.
  const host = { ...machine("Host", "other"), is_remote: true };
  await withBanner([asking(0), host], [parked("h1", "Host")], (el) => { expect(el.querySelector("[data-blocked-banner]")).toBeNull(); }, false);

  // Without a refusal, staying is still the person's to choose.
  await withBanner([asking(0, false)], [parked("m1", "Mac")], async (host) => {
    await act(async () => button(host, "stay on")!.click());
    expect(button(host, "use spare@example.com")).toBeDefined();
  }, false);
}, 60_000);

test("a recommended switch moves only the machine that recommends it, in any order and beside a machine with the same accounts", async () => {
  const now = Date.now();
  const pair = (label: string, current: number, third: number) => ({
    ...machine(label, "spare"),
    profiles: Object.entries({ current, spare: 30, third }).map(([name, percent]) => ({
      name, email: name + "@example.com", usage: { fetched_at: now, weekly: { percent, resets_at: now + 3600000 } },
    })),
  });
  const asks = (d: ReturnType<typeof pair>) => ({
    ...d, auto_switch: true, ask_first: true,
    auto_switch_state: { last_decision: { at: now - 60_000, kind: "propose", from_email: "current@example.com", target_name: "spare", target_email: "spare@example.com", target_percent: 30, parked_count: 1 } },
  });
  const cases = [
    // The machines read the third account differently, so they never shared a row.
    { mac: asks(pair("Mac", 100, 75)), host: pair("Host", 100, 100), stop: "limit" },
    { mac: asks(pair("Mac", 100, 75)), host: { ...pair("Host", 100, 100), is_remote: true }, stop: "limit" },
    // The same accounts, readings and stops: only the recommendation tells them apart.
    { mac: asks(pair("Mac", 40, 75)), host: pair("Host", 40, 75), stop: "connection" },
  ];
  for (const { mac, host, stop } of cases) for (const hostFirst of [true, false]) {
    const rows = [parked("h1", "Host", { pending_api_error_kind: "connection" }), parked("m1", "Mac", { pending_api_error_kind: stop })];
    const order = <T,>(list: T[]) => (hostFirst ? list : [...list].reverse());
    await withBanner(order([host, mac] as object[]), order(rows), async (el) => {
      const button = (label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;
      const sent: any[] = [];
      useInboxStore.setState({ requestAccountSwitch: (async (_id: string, args: any) => { sent.push(args); return { conversations: 1, command_ids: ["c"], unreachable: 0 }; }) as any });
      await act(async () => button("Continue 2").click());
      expect(sent.flatMap((a) => a.conversation_ids.map((id: string) => [id, a.email])).sort()).toEqual([["h1", undefined], ["m1", "spare@example.com"]]);
    });
    // Staying put is the recommending machine's choice too, and leaves the other where it was.
    await withBanner(order([host, mac] as object[]), order(rows), async (el) => {
      const button = (label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;
      await act(async () => button("stay on").click());
      const sent: any[] = [];
      useInboxStore.setState({ requestAccountSwitch: (async (_id: string, args: any) => { sent.push(args); return { conversations: 1, command_ids: ["c"], unreachable: 0 }; }) as any });
      await act(async () => button("Continue 2").click());
      expect(sent.flatMap((a) => a.conversation_ids.map((id: string) => [id, a.email])).sort()).toEqual([["h1", undefined], ["m1", undefined]]);
    });
  }
}, 60_000);

test("a full context is compacted only where its machine's account can take the /compact", async () => {
  const now = Date.now();
  const full = ["c1", "c2"].map((id) => parked(id, "Mac", { pending_api_error_kind: "context" }));
  const mac = machine("Mac", "spare");
  const buttons = (host: HTMLElement) => [...host.querySelectorAll("button")].map((b) => b.textContent);
  const signedOut = { ...mac, fleet_store: undefined, launch_profile: undefined, active_email: undefined, profiles: [{ ...mac.profiles[1], login_expired_at: now - 1000 }] };
  await withBanner([signedOut], full, (host) => {
    expect(buttons(host).filter((label) => label?.startsWith("Compact"))).toEqual([]);
    expect(host.textContent).toContain("Sign in as spare@example.com");
  });
  await withBanner([mac], full, (host) => { expect(buttons(host)).toContain("Compact 2"); });
  await withBanner([{ ...mac, auto_switch_state: { exhausted_at: now - 1000 }, profiles: mac.profiles.map((p) => ({ ...p, usage: { ...p.usage, fetched_at: now - 60_000 } })) }], full, (host) => {
    expect(buttons(host).filter((label) => label?.startsWith("Compact"))).toEqual([]);
    expect(buttons(host).some((label) => label?.startsWith("Clear"))).toBe(true);
  });
}, 60_000);

test("an account picked for two machines stays picked on both when a reading on one of them splits their row", async () => {
  const now = Date.now();
  const mac = (label: string, three: number) => ({
    ...machine(label, "one"),
    profiles: Object.entries({ current: 100, one: 10, two: 20, three }).map(([name, percent]) => ({
      name, email: name + "@example.com", usage: { fetched_at: now, weekly: { percent, resets_at: now + 3600000 } },
    })),
  });
  await withBanner([mac("A", 40), mac("B", 40)], [parked("a1", "A"), parked("b1", "B")], async (host) => {
    const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;
    expect(host.querySelectorAll("[data-blocked-lane]")).toHaveLength(1);
    await act(async () => button("currentone").click());
    await act(async () => button("two").click());
    await act(async () => useInboxStore.setState(accounts([mac("A", 40), mac("B", 100)])));
    expect(host.querySelectorAll("[data-blocked-lane]")).toHaveLength(2);
    const sent: any[] = [];
    useInboxStore.setState({ requestAccountSwitch: (async (_id: string, args: any) => { sent.push(args); return { conversations: 2, command_ids: ["c"], unreachable: 0 }; }) as any });
    await act(async () => button("Continue 2").click());
    expect(sent.flatMap((a) => a.conversation_ids.map((id: string) => [id, a.email])).sort()).toEqual([["a1", "two@example.com"], ["b1", "two@example.com"]]);
  });
}, 60_000);

test("a session signed out on another Mac continues on an account that Mac holds, not by signing in on this one", async () => {
  const now = Date.now();
  const laptop = { ...machine("Laptop", "ashley"), active_email: "laptop@example.com" };
  const token = { stored_at: now, expires_at: now + 86_400_000 };
  const rented = {
    label: "Rented", device_id: "Rented", online: true, is_remote: false,
    profiles: [{ name: "pool-bea", email: "bea@example.com", setup_token: token, usage: { fetched_at: now, weekly: { percent: 33, resets_at: now + 3600000 } } }],
  };
  await withBanner([laptop, rented], [parked("s1", "Rented", { pending_api_error_kind: "auth" })], async (host) => {
    expect(host.textContent).not.toContain("Sign in as");
    const sent: any[] = [];
    useInboxStore.setState({ requestAccountSwitch: (async (_id: string, args: any) => { sent.push(args); return { conversations: 1, command_ids: ["c"], unreachable: 0 }; }) as any });
    await act(async () => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Continue 1")!.click());
    expect(sent.map((a) => [a.email, a.conversation_ids])).toEqual([["bea@example.com", ["s1"]]]);
  });
  // With no account to use there, the sign-in is for that Mac and never names the laptop's login.
  await withBanner([laptop, { ...rented, profiles: [] }], [parked("s1", "Rented", { pending_api_error_kind: "auth" })], (host) => {
    expect(host.textContent).toContain("Sign in as");
    expect(host.textContent).not.toContain("laptop@example.com");
  });
  // Its login died with room left and its only other account is spent: the sign-in, and the spent account by name.
  const dead = { name: "me", email: "me@example.com", login_expired_at: now - 1000, usage: { fetched_at: now, weekly: { percent: 10, resets_at: now + 3600000 } } };
  const spentCopy = { ...rented.profiles[0], usage: { fetched_at: now, weekly: { percent: 100, resets_at: now + 3600000 } } };
  await withBanner([laptop, { ...rented, active_email: "me@example.com", profiles: [dead, spentCopy] }], [parked("s1", "Rented", { pending_api_error_kind: "auth" })], (host) => {
    expect(host.textContent).toContain("Sign in as me@example.com");
    expect(host.textContent).toContain("bea used up");
    expect(host.textContent).not.toContain("me used up");
    expect(host.querySelector("[data-blocked-lane=wait]")?.textContent).toContain("Week 100%");
  });
  // The same Mac after /logout names no account of its own, and signing in still helps.
  await withBanner([laptop, { ...rented, profiles: [dead, { ...spentCopy, pool_share_id: "s1" }] }], [parked("s1", "Rented", { pending_api_error_kind: "auth" })], (host) => {
    expect(host.textContent).toContain("Sign in as me@example.com");
    expect(host.textContent).toContain("bea used up");
  });
  // Other sessions stopped on something else, there or on another machine: that lane still has only the sign-in.
  const loggedOut = { ...rented, profiles: [dead, { ...spentCopy, pool_share_id: "s1" }] };
  const onLogin = parked("s1", "Rented", { pending_api_error_kind: "auth" });
  const mixes = [
    [onLogin, parked("s2", "Rented", { pending_api_error_kind: "limit" })],
    [onLogin, parked("s2", "Rented", { pending_api_error_kind: "connection" })],
    [onLogin, parked("s2", "Laptop", { pending_api_error_kind: "limit" })],
    [parked("s2", "Rented", { pending_api_error_kind: "limit" })],
  ];
  for (const mix of mixes) {
    await withBanner([laptop, loggedOut], mix, (host) => {
      expect(host.textContent).toContain("Sign in as me@example.com");
      // It promises a restart only when a session stopped on login.
      expect(host.textContent!.includes("restarts the signed-out session")).toBe(mix.includes(onLogin));
    });
  }
  // A Mac that is signed out itself takes over an offline one's session: the sign-in is on the Mac that runs it.
  for (const kind of ["auth", "limit"]) {
    await withBanner([{ ...loggedOut, label: "Laptop", device_id: "Laptop" }, { ...rented, online: false }], [parked("s1", "Rented", { pending_api_error_kind: kind })], (host) => {
      expect(host.textContent).toContain("Sign in as me@example.com");
    });
  }
  // Signed out of its only account, which has room: nothing to continue on, whatever stopped the sessions.
  await withBanner([{ ...laptop, active_email: "me@example.com", launch_profile: undefined, fleet_store: undefined, profiles: [dead] }], [parked("s1", "Laptop", { pending_api_error_kind: "auth" }), parked("s2", "Laptop", { pending_api_error_kind: "limit" })], (host) => {
    expect(host.textContent).toContain("Sign in as me@example.com");
    expect(host.textContent).toContain("Signed out");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Continue"))).toBe(false);
  });
  // Its config still names another saved login, a spent one: the sign-in is for the one with room.
  const spentLogin = { ...dead, name: "x", email: "x@example.com", usage: spentCopy.usage };
  await withBanner([laptop, { ...rented, active_email: "x@example.com", profiles: [dead, spentLogin, { ...spentCopy, pool_share_id: "s1" }] }], [parked("s1", "Rented", { pending_api_error_kind: "auth" })], (host) => {
    expect(host.textContent).toContain("Sign in as me@example.com");
    expect(host.textContent).not.toContain("Sign in as x@example.com");
  });
  // With that Mac offline, signing in on the laptop would not bring its login back.
  await withBanner([laptop, { ...rented, online: false }], [parked("s1", "Rented", { pending_api_error_kind: "auth" })], (host) => {
    expect(host.textContent).not.toContain("Sign in as");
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

test("a fresh account outage after clearing resets unticked rows, resets picked account, and auto-expands workers-only", async () => {
  const now = Date.now();
  const before = useInboxStore.getState();
  const activeMac: any = {
    device_id: "active-mac", label: "active-mac", display_name: "Work Mac", platform: "darwin",
    last_seen: now, is_remote: false, local_project_roots: [], online: true,
  };
  const limitRow = (prefix: string): any => ({
    _id: prefix.padEnd(32, "0"), title: `Limit ${prefix}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now, agent_status: "idle", last_heartbeat: now,
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now,
  });
  const workerRow = (prefix: string): any => ({
    ...limitRow(prefix), title: `Worker ${prefix}`, session_id: "agent-" + prefix,
  });
  const a1 = limitRow("a1"), a2 = limitRow("a2"), a3 = limitRow("a3");
  const n1 = limitRow("n1"), n2 = limitRow("n2"), n3 = limitRow("n3");
  const w1 = workerRow("w1"), w2 = workerRow("w2");
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [activeMac],
    settingsData: {
      [settingsDataKey("devices", VIEWER)!]: { value: [activeMac] },
      ...accounts([machine("Work Mac", "ashley", "active-mac")]).settingsData,
    } as any,
    sessions: { [a1._id]: a1, [a2._id]: a2, [a3._id]: a3 } as any,
    clientState: { ...before.clientState, dismissed: {} },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = offlineConvexClient("https://example.convex.cloud");
  const buttons = (prefix: string) => Array.from(document.querySelectorAll("button")).filter((b) => b.textContent?.startsWith(prefix));
  try {
    await act(async () => root.render(
      <MemoryRouter><ConvexProvider client={client}><SessionListPanel onSessionSelect={() => {}} /></ConvexProvider></MemoryRouter>,
    ));
    // Sequence 1 + 2: untick one session AND change the picked account away from the default ("current → ashley"), then clear all.
    const showBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Show list"))!;
    await act(async () => showBtn.click());
    const checkboxes = [...host.querySelectorAll<HTMLInputElement>("[data-blocked-banner] input[type=checkbox]")];
    await act(async () => checkboxes[1].click());
    expect(buttons("Continue ")[0].textContent).toBe("Continue 2");
    expect(buttons("currentashley")).toHaveLength(1);
    await act(async () => buttons("currentashley")[0].click());
    await act(async () => buttons("Stay on")[0].click());
    expect(buttons("currentashley")).toHaveLength(0);

    // Outage clears completely, then 3 new sessions hit a limit.
    await act(async () => useInboxStore.setState({ sessions: {} as any }));
    await act(async () => useInboxStore.setState({ sessions: { [n1._id]: n1, [n2._id]: n2, [n3._id]: n3 } as any }));
    // All 3 new sessions start ticked ("Continue 3") and account resets back to the recommended switch ("currentashley").
    expect(buttons("Continue ")[0].textContent).toBe("Continue 3");
    expect(buttons("currentashley")).toHaveLength(1);

    // Sequence 3: outage clears, then 2 workers alone become blocked while page is open → list opens automatically.
    await act(async () => useInboxStore.setState({ sessions: {} as any }));
    await act(async () => useInboxStore.setState({ sessions: { [w1._id]: w1, [w2._id]: w2 } as any }));
    expect(host.textContent).toContain("Worker w1");
    expect(host.textContent).toContain("Worker w2");
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("unlaned blocked rows show their own causes instead of borrowing the fleet headline cause", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const activeMac: any = {
    device_id: "active-mac", label: "active-mac", display_name: "Work Mac", platform: "darwin",
    last_seen: now, is_remote: false, local_project_roots: [], online: true,
  };
  const oldMac: any = {
    device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin",
    last_seen: now - 2 * HOUR, is_remote: false, local_project_roots: [], online: false,
  };
  const mk = (prefix: string, kind: string): any => ({
    _id: prefix.padEnd(32, "0"), title: `Sess ${prefix}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now, agent_status: "idle", last_heartbeat: now,
    pending_api_error: true, pending_api_error_kind: kind, pending_api_error_at: now,
  });
  const l1 = mk("l1", "limit"), l2 = mk("l2", "limit"), l3 = mk("l3", "limit");
  const ctx = mk("cx", "context");
  const saf = mk("sf", "safety");
  const waitingRow: any = {
    _id: "uw".padEnd(32, "0"), title: "Waiting row", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - 2 * HOUR, agent_status: "stopped", last_heartbeat: now - 3 * HOUR,
    has_pending: true, pending_since: now - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 3 * HOUR,
  };
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [activeMac, oldMac],
    settingsData: {
      [settingsDataKey("devices", VIEWER)!]: { value: [activeMac, oldMac] },
      ...accounts([machine("Work Mac", "ashley", "active-mac")]).settingsData,
    } as any,
    sessions: { [l1._id]: l1, [l2._id]: l2, [ctx._id]: ctx } as any,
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
    const banner = host.querySelector("[data-blocked-banner]")!;
    expect(banner.textContent).toContain("Sess cx");
    expect(banner.textContent).toContain("context full");
    const cxRow = [...banner.querySelectorAll("button")].find((b) => b.textContent?.includes("Sess cx"))!;
    expect(cxRow.textContent).not.toContain("usage limits");

    await act(async () => {
      useInboxStore.setState({
        sessions: { [l1._id]: l1, [l2._id]: l2, [l3._id]: l3, [ctx._id]: ctx, [saf._id]: saf, [waitingRow._id]: waitingRow } as any,
      });
    });
    expect(banner.textContent).not.toContain("2 usage limits");
    expect(banner.textContent).toContain("context full");
    expect(banner.textContent).toContain("safety");
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("Review N safety stops always opens the list and never collapses it when already open", async () => {
  const now = Date.now();
  const before = useInboxStore.getState();
  const activeMac: any = {
    device_id: "active-mac", label: "active-mac", display_name: "Work Mac", platform: "darwin",
    last_seen: now, is_remote: false, local_project_roots: [], online: true,
  };
  const mk = (prefix: string, kind: string): any => ({
    _id: prefix.padEnd(32, "0"), title: `Sess ${prefix}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now, agent_status: "idle", last_heartbeat: now,
    pending_api_error: true, pending_api_error_kind: kind, pending_api_error_at: now,
  });
  const l1 = mk("rl1", "limit"), l2 = mk("rl2", "limit");
  const s1 = mk("rs1", "safety"), s2 = mk("rs2", "safety");
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [activeMac],
    settingsData: {
      [settingsDataKey("devices", VIEWER)!]: { value: [activeMac] },
      ...accounts([machine("Work Mac", "ashley", "active-mac")]).settingsData,
    } as any,
    sessions: { [l1._id]: l1, [l2._id]: l2, [s1._id]: s1, [s2._id]: s2 } as any,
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
    const banner = host.querySelector("[data-blocked-banner]")!;
    // Open via Show list first: both safety stops are listed.
    const showBtn = [...banner.querySelectorAll("button")].find((b) => b.textContent?.includes("Show list"))!;
    await act(async () => showBtn.click());
    expect(banner.textContent).toContain("Sess rs1");
    expect(banner.textContent).toContain("Sess rs2");
    expect(banner.textContent).toContain("Hide list");

    // Pressing "Review 2 safety stops" while already open keeps them visible and keeps "Hide list".
    const reviewBtn = [...banner.querySelectorAll("button")].find((b) => b.textContent?.includes("Review 2 safety stops"))!;
    await act(async () => reviewBtn.click());
    expect(banner.textContent).toContain("Sess rs1");
    expect(banner.textContent).toContain("Sess rs2");
    expect(banner.textContent).toContain("Hide list");
    expect(banner.textContent).not.toContain("Show list");
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("a single full-context session alongside limit blocks has a checkbox so it can be kept out of Continue, with or without waiting machines", async () => {
  const now = Date.now();
  const HOUR = 3_600_000;
  const before = useInboxStore.getState();
  const activeMac: any = {
    device_id: "active-mac", label: "active-mac", display_name: "Work Mac", platform: "darwin",
    last_seen: now, is_remote: false, local_project_roots: [], online: true,
  };
  const oldMac: any = {
    device_id: "old-mac", label: "old-mac", display_name: "Studio Mac", platform: "darwin",
    last_seen: now - 2 * HOUR, is_remote: false, local_project_roots: [], online: false,
  };
  const mk = (prefix: string, kind: string): any => ({
    _id: prefix.padEnd(32, "0"), title: `Sess ${prefix}`, status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "active-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now, agent_status: "idle", last_heartbeat: now,
    pending_api_error: true, pending_api_error_kind: kind, pending_api_error_at: now,
  });
  const l1 = mk("fl1", "limit"), l2 = mk("fl2", "limit");
  const ctx = mk("fcx", "context");
  const waitingRow: any = {
    _id: "fw".padEnd(32, "0"), title: "Waiting on offline Mac", status: "active", agent_type: "claude_code", message_count: 8,
    owner_device_id: "old-mac", user_id: VIEWER, owned_by_me: true, project_path: "/repo",
    updated_at: now - 2 * HOUR, agent_status: "stopped", last_heartbeat: now - 3 * HOUR,
    has_pending: true, pending_since: now - 2 * HOUR, is_unresponsive: true,
    thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: now - 3 * HOUR,
  };
  useInboxStore.setState({
    clientStateInitialized: true,
    currentUser: { _id: VIEWER } as any,
    machineRoster: [activeMac, oldMac],
    settingsData: {
      [settingsDataKey("devices", VIEWER)!]: { value: [activeMac, oldMac] },
      ...accounts([machine("Work Mac", "ashley", "active-mac")]).settingsData,
    } as any,
    sessions: { [l1._id]: l1, [l2._id]: l2, [ctx._id]: ctx } as any,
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
    const banner = host.querySelector("[data-blocked-banner]")!;
    // Without waiting machines: Continue 3 → untick the full-context row → Continue 2 (row stays in banner).
    expect([...banner.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 3")).toBe(true);
    const ctxRow = [...banner.querySelectorAll("div")].find((d) => d.textContent?.includes("Sess fcx") && d.querySelector("input[type=checkbox]"))!;
    expect(ctxRow).toBeDefined();
    const ctxCb = ctxRow.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(ctxCb.checked).toBe(true);
    await act(async () => ctxCb.click());
    expect([...banner.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 2")).toBe(true);
    expect(banner.textContent).toContain("Sess fcx");

    // Re-tick full-context, add a waiting machine, and verify the checkbox still works in mixed mode.
    await act(async () => ctxCb.click());
    await act(async () => {
      useInboxStore.setState({
        sessions: { [l1._id]: l1, [l2._id]: l2, [ctx._id]: ctx, [waitingRow._id]: waitingRow } as any,
      });
    });
    expect([...banner.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 3")).toBe(true);
    const mixedCtxCb = [...banner.querySelectorAll("div")]
      .find((d) => d.textContent?.includes("Sess fcx") && d.querySelector("input[type=checkbox]"))!
      .querySelector<HTMLInputElement>("input[type=checkbox]")!;
    await act(async () => mixedCtxCb.click());
    expect([...banner.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue 2")).toBe(true);
  } finally {
    await act(async () => root.unmount());
    useInboxStore.setState(before, true);
    host.remove();
    void client.close();
  }
}, 60_000);

test("Dismiss puts the banner away for good, a later outage included, and the header pill still opens it", async () => {
  const { clientState } = useInboxStore.getState();
  useInboxStore.setState({ clientState: { ...clientState, dismissed: {} } });
  const button = (host: HTMLElement, label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label);
  const devices = [machine("Mac", "ashley")];
  const outage = (at: number) => [0, 1, 2].map((i) => parked(`d${at}${i}`, "Mac", { pending_api_error_at: at }));
  try {
    await withBanner(devices, outage(Date.now()), async (host) => {
      await act(async () => button(host, "Dismiss")!.click());
      expect(host.querySelector("[data-blocked-banner]")).toBeNull();
    }, false);
    // Two days on, past any snooze, with new sessions stopped.
    const realNow = Date.now;
    const later = realNow() + 48 * 3_600_000;
    Date.now = () => later;
    try {
      await withBanner(devices, outage(later), (host) => { expect(host.querySelector("[data-blocked-banner]")).toBeNull(); }, false);
      await withBanner(devices, outage(later), async (host) => {
        expect(host.querySelector("[data-blocked-banner]")).not.toBeNull();
        await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label='Open this by itself when sessions stop']")!.click());
      });
      await withBanner(devices, outage(later), (host) => { expect(host.querySelector("[data-blocked-banner]")).not.toBeNull(); }, false);
    } finally { Date.now = realNow; }
  } finally { useInboxStore.setState({ clientState }); }
}, 60_000);

test("Fix everything reviews first, then switches a spent Codex session to Claude and tells it to continue", async () => {
  const now = Date.now();
  const mac = { ...machine("Mac", "ashley"), codex_accounts: { active_email: "cx@example.com", profiles: [{ name: "cx", email: "cx@example.com", usage: { fetched_at: now, weekly: { percent: 100, resets_at: now + 3_600_000 } } }] } };
  const id = "c".repeat(32);
  const { convCommand, sendMessage, sessions } = useInboxStore.getState();
  const calls: any[] = [];
  const row = parked(id, "Mac", { agent_type: "codex" });
  useInboxStore.setState({
    sessions: { [id]: row } as any,
    convCommand: (async (conv: string, command: string, args: any) => { calls.push([command, conv, args.agent_type]); return {}; }) as any,
    sendMessage: ((conv: string, text: string) => { calls.push(["send", conv, text]); }) as any,
  });
  try {
    await withBanner([mac], [row], async (host) => {
      expect(host.querySelector("[data-blocked-lane=wait]")).not.toBeNull();
      await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Fix everything")!.click());
      expect(calls).toEqual([]);
      await act(async () => document.querySelector<HTMLButtonElement>("[data-switch-confirm]")!.click());
      expect(calls).toEqual([["switchSessionAgent", id, "claude_code"], ["send", id, "continue"]]);
    });
  } finally { useInboxStore.setState({ convCommand, sendMessage, sessions }); }
}, 60_000);

test("waiting machines offered the same account share one button, which opens it to all of them", async () => {
  const now = Date.now();
  // Each holds a different spent account beside the shared one, so each waits on its own row.
  const spent = (label: string, own: string) => {
    const m = machine(label, own);
    return { ...m, profiles: m.profiles.map((p) => ({ ...p, usage: { fetched_at: now, weekly: { percent: 100, resets_at: now + 3_600_000 } } })) };
  };
  const { accountPool, setAccountDevices } = useInboxStore.getState();
  const calls: any[] = [];
  useInboxStore.setState({
    accountPool: { p1: { _id: "p1", mine: true, team_id: null, email: "spare@example.com", device_ids: ["Laptop"], split: [], usage: { fetched_at: now, session: { percent: 3, resets_at: now + 3_600_000 }, weekly: { percent: 7, resets_at: now + 3_600_000 } } } } as any,
    setAccountDevices: ((email: string, ids: string[]) => { calls.push([email, ids]); }) as any,
  });
  try {
    await withBanner([spent("Mac", "ashley"), spent("Linux", "bea"), spent("Mini", "cy")], [parked("m1", "Mac"), parked("l1", "Linux"), parked("i1", "Mini")], async (host) => {
      expect(host.querySelectorAll("[data-blocked-lane=wait]")).toHaveLength(3);
      const offers = host.querySelectorAll<HTMLButtonElement>("[data-open-account]");
      expect([...offers].map((b) => b.textContent)).toEqual(["Use spare now7% used"]);
      await act(async () => offers[0].click());
      expect(calls).toEqual([]);
      const review = document.querySelector("[role=dialog]")!.textContent!;
      for (const label of ["Mac", "Linux", "Mini"]) expect(review).toContain(label);
      await act(async () => document.querySelector<HTMLButtonElement>("[data-switch-confirm]")!.click());
      expect(calls).toEqual([["spare@example.com", ["Laptop", "Linux", "Mac", "Mini"]]]);
    });
  } finally { useInboxStore.setState({ accountPool, setAccountDevices }); }
}, 60_000);
