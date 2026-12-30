import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { QUEUE_START_SPACING_MS, RESUME_BURST_SPACING_MS, type QueueSample } from "@codecast/shared/contracts";
import { AccountLifecycleGate } from "./accountLifecycleGate.js";
import { HELD_RECHECK_MS, SwitchContinueQueue, type SwitchPark } from "./switchContinues.js";
import { claudeProfileRefused } from "./claudeProfileLaunch.js";
import { noteResumeCancelled, resumeClaim } from "./resumeClaim.js";
import { transcriptRebuild } from "./transcriptRebuild.js";
import { codexProfileRefused } from "./codexProfileLaunch.js";
import { FLEET_GATE_ACCOUNT, trackSwitchQueue, untrackSwitchQueue, waitingForRestart, type FleetState } from "./ccFleetState.js";
import { paneOnCurrentFleet, type LiveClaudeSession } from "./ccLiveGate.js";
import { limitDialogOnPane } from "./interactivePrompt.js";
import { classifyTranscriptTail } from "./transcriptTurnStart.js";
import { blockAt, functionBlock } from "./test-helpers/sourceRegion.js";
import { waitFor } from "./test-helpers/messagingHarness.js";

const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
const resumeSource = [functionBlock(source, "resumeAllowed").text, functionBlock(source, "autoResumeSession").text].join("\n");
const ownedSource = functionBlock(source, "ownedByOtherDevice").text.replace("export ", "");
const ownerSource = functionBlock(source, "resumeOwnerVerdict").text.replace("export ", "");
const switchSource = blockAt(source, source.indexOf('      case "switch_account": {')).text;
type Resume = (id: string, content: string, cache: object, cwd?: string, conversation?: string, agent?: string, opts?: object) => Promise<boolean>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

const GB = 1024 ** 3;

function harness(refresh?: Promise<void>, drainFails = false) {
  const gate = new AccountLifecycleGate();
  const events: string[] = [];
  const now = 1_800_000_000_000;
  const state = {
    account: "old", forbidden: false, owner: "local", ownerReads: 0, resumeAcquires: 0, switchAcquires: 0, swapping: new Set<string>(),
    now,
    // A session's transcript: parked on a limit (owed) unless the test says it finished.
    parks: new Map<string, SwitchPark>(),
    // What a session's process still holds, which a restart would cut.
    held: new Map<string, string>(),
    sample: { at: now, memoryTotal: 64 * GB, memoryAvailable: 40 * GB, memoryAvailableIsEstimate: false, pressure: "normal" } as QueueSample,
    // How a profile switch lands ("fleet": the store moved), and the fleet store's view of live panes.
    switchMode: "keychain" as "keychain" | "fleet",
    fleet: null as FleetState | null,
    procs: new Map<string, { pid: number; onStore: boolean }>(),
    panes: new Map<string, LiveClaudeSession>(),
  };
  const hooks = {
    launch: (async () => true) as Resume,
    swap: (_profile: string) => {},
    ownerRead: async () => {},
    kill: async (_conversation: string, _session?: string) => {},
    enqueue: async (_conversation: string) => {},
  };
  const acquireResume = gate.acquireResume.bind(gate);
  gate.acquireResume = agent => { state.resumeAcquires++; return acquireResume(agent); };
  const acquireSwitch = gate.acquireSwitch.bind(gate);
  gate.acquireSwitch = () => { state.switchAcquires++; return acquireSwitch(); };
  const resumeInFlight = new Map<string, Promise<boolean>>();
  const resumeInFlightStarted = new Map<string, number>();
  const resumeSessionCache = new Map<string, string>();
  const hibernationInFlight = new Map<string, { cancel: () => void; done: Promise<void> }>();
  const expectedHibernationExits = new Map<string, unknown>();
  const sync = {
    getConversationOwnerInfo: async () => {
      state.ownerReads++;
      await hooks.ownerRead();
      return { ownerDeviceId: state.owner, ownerOnline: true };
    },
    enqueueUserMessage: async (conversation: string, _content?: string, _clientId?: string) => {
      events.push(`enqueue:${conversation}`);
      await hooks.enqueue(conversation);
    },
  };
  const switchContinues = new SwitchContinueQueue({
    now: () => state.now,
    deviceId: () => "local",
    sample: async () => ({ ...state.sample, at: state.now }),
    parkOf: (conversation) => state.parks.get(conversation) ?? { owed: true, mark: `limit:${conversation}` },
    restart: async (conversation) => {
      const held = state.held.get(conversation);
      if (!held) events.push(`kill:${conversation}`);
      return held ?? null;
    },
    enqueue: async (conversation, clientId) => { await sync.enqueueUserMessage(conversation, "continue", clientId); return true; },
    log: () => {},
  });
  const deps = {
    switchContinues: async () => switchContinues,
    accountLifecycleGate: gate, resumeInFlight, resumeInFlightStarted, resumeSessionCache,
    hibernationInFlight, expectedHibernationExits, lastResumeAt: new Map<string, number>(),
    RESUME_IN_FLIGHT_TIMEOUT_MS: 60_000,
    resumeClaim, transcriptRebuild, runningIdOf: (id: string) => id, noteResumeCancelled,
    swapHeld: (id: string) => state.swapping.has(id),
    backendSwitchHeld: () => false,
    claudeSdkBackend: null, resumedAs: (id: string) => id,
    conversationForbidsResurrection: async () => state.forbidden,
    syncServiceRef: sync, deviceId: () => "local", isRemoteDevice: () => false,
    log: () => {}, logDelivery: () => {}, claudeProfileRefused,
    codexProfileRefusedLazy: async (err: unknown, otherwise: (err: unknown) => false) => codexProfileRefused(err, () => {}, otherwise),
    resumeInnerForTests: async (...args: Parameters<Resume>) => {
      events.push(`launch:${args[0]}:${state.account}`);
      return hooks.launch(...args);
    },
    autoResumeSessionInner: () => { throw new Error("unexpected real launch"); },
    clearHibernationPark: (id: string) => { events.push(`clear:${id}`); },
    clearResumeFailures: () => {},
    injectViaTmux: async (_target: string, content: string) => { events.push(`inject:${content}`); },
    switchFleetTo: async (profile: string) => {
      hooks.swap(profile);
      state.account = profile;
      events.push(`swap:${profile}`);
      return { to: profile, mode: state.switchMode };
    },
    buildReverseConversationCache: (cache: Record<string, string>) => cache,
    readConversationCache: () => Object.fromEntries([...state.procs.keys()].map((conv) => [conv, `session-${conv}`])),
    fleetStoreDir: () => "/fleet",
    readFleetState: () => state.fleet,
    findSessionProcess: async (sessionId: string) => {
      const proc = state.procs.get(sessionId.replace(/^session-/, ""));
      return proc ? { pid: proc.pid } : null;
    },
    followsCredentialStore: (pid: number) => [...state.procs.values()].find((p) => p.pid === pid)?.onStore ?? null,
    liveClaudePaneOf: (conv: string) => state.panes.get(conv),
    paneOnCurrentFleet,
    shortId: (id: string) => id.slice(0, 8),
    restartForAccountSwitch: async (conv: string, session?: string) => {
      const held = state.held.get(conv);
      if (held) return { stopped: false, held };
      events.push(`kill:${conv}`);
      await hooks.kill(conv, session);
      return { stopped: true };
    },
    readActiveCredentialAsync: async () => "active-login",
    snapshotActiveCredential: async (name: string, credential: string) => {
      expect(credential).toBe("active-login");
      return { name };
    },
    deleteProfile: () => ({}), verifyActiveIdentity: async () => null,
    sendHeartbeat: async () => {},
    trackSwitchQueue, untrackSwitchQueue,
    pushCredentialToRemoteHosts: async () => {}, maintainCcUsageSnapshots: async () => {},
    codexUsageRefreshInFlight: refresh,
    switchCodexAccount: (name: string, request: { from: string }) => {
      if (request.from !== "current@example.org") throw new Error("stale request");
      events.push("codex:" + name);
    },
    settleCodexMain: async () => { events.push("settled"); if (drainFails) throw Error("busy"); },
    pushAgentAuthToRemoteHosts: async () => { events.push("push"); },
    maintainCodexUsageSnapshot: async () => { events.push("meters"); },
  };
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`
    ${ownedSource}
    ${ownerSource}
    ${resumeSource}
    async function switchAccount(parsed) {
      const commandArgs = JSON.stringify(parsed), commandId = "test-command";
      let result, error;
      switch ("switch_account") { ${switchSource} }
      return { result, error };
    }
  `);
  const runtime = new Function(...Object.keys(deps), `${code}; return { resume: autoResumeSession, switchAccount };`)(...Object.values(deps)) as {
    resume: Resume;
    switchAccount: (args: Record<string, unknown>) => Promise<{ result?: string; error?: string }>;
  };
  return { ...runtime, switchContinues, gate, state, hooks, events, resumeInFlight, resumeInFlightStarted, resumeSessionCache, hibernationInFlight, expectedHibernationExits };
}

test("a switch waits for a running probe and still propagates after a drain timeout", async () => {
  const probe = deferred();
  const h = harness(probe.promise, true);
  const change = h.switchAccount({ codex_switch: { from: "current@example.org", profile: "next" } });
  await Promise.resolve();
  expect(h.events).toEqual([]);
  probe.resolve();
  const out = await change;
  expect(out.error).toBeUndefined();
  expect(JSON.parse(out.result!)).toEqual({ switched: "next", restart_pending: true });
  expect(h.events).toEqual(["codex:next", "settled", "push", "meters"]);
});

test("Codex switch settles the server, pushes the new login and leaves continuation to the next check", async () => {
  const h = harness();
  const request = { profile: "next", from: "current@example.org", to: "next@example.org" };
  const stale = await h.switchAccount({ codex_switch: { ...request, from: "old@example.org" } });
  expect(stale.error).toBe("stale request");
  expect(h.events).toEqual([]);
  const out = await h.switchAccount({ codex_switch: request, continue_blocked: false });
  expect(out.error).toBeUndefined();
  expect(JSON.parse(out.result!)).toEqual({ switched: "next" });
  expect(h.events).toEqual(["codex:next", "settled", "push", "meters"]);
  expect(h.state.account).toBe("old");
});

test("account switch proceeds once Claude has spawned, without waiting for the prompt", async () => {
  const h = harness(), ready = deferred();
  h.hooks.launch = async (...args) => {
    (args[6] as { onProcessSpawned?: () => void } | undefined)?.onProcessSpawned?.();
    await ready.promise;
    return true;
  };
  const launch = h.resume("booting", "", {}, undefined, "conv", "claude");
  await waitFor(() => h.events.includes("launch:booting:old"));
  const change = h.switchAccount({ profile: "new", continue_blocked: false });
  await waitFor(() => h.events.includes("swap:new"));
  expect(h.state.account).toBe("new");
  ready.resolve();
  expect((await change).error).toBeUndefined();
  expect(await launch).toBe(true);
});

test("a resume of a session a herdr take is swapping starts nothing, and goes ahead once the hold lifts", async () => {
  const h = harness();
  let launches = 0;
  h.hooks.launch = async () => { launches++; return true; };
  h.state.swapping.add("taken");
  expect(await h.resume("taken", "", {}, undefined, "conv", "claude")).toBe(false);
  expect(launches).toBe(0);
  h.state.swapping.delete("taken");
  expect(await h.resume("taken", "", {}, undefined, "conv", "claude")).toBe(true);
  expect(launches).toBe(1);
});

test("a switch still waiting on the gate reports its sessions as waiting to restart, until it ends", async () => {
  const h = harness();
  const release = await h.gate.acquireResume("claude");
  h.hooks.swap = () => { throw new Error("no saved login"); };
  const change = h.switchAccount({ profile: "new", conversation_ids: ["a"], follow_ids: ["b"] });
  await waitFor(() => h.state.switchAcquires === 1);
  expect(waitingForRestart()).toEqual(["a", "b"]);
  release();
  expect((await change).error).toContain("no saved login");
  expect(waitingForRestart()).toEqual([]);
});

// A running Claude Code keeps the credential it launched with, so after the
// fleet store moves only a pane launched since the move is on the new account.
test("a fleet move restarts followers whose pane launched before it, and leaves the rest following", async () => {
  const h = harness();
  const moved = h.state.now;
  h.state.switchMode = "fleet";
  h.state.fleet = { profile: "new", via: "login", expires_at: moved + 3_600_000, written_at: moved, profile_since: moved };
  const live = (conv: string, pid: number, pane?: LiveClaudeSession, onStore = true) => {
    h.state.procs.set(conv, { pid, onStore });
    if (pane) h.state.panes.set(conv, pane);
  };
  live("before", 1, { id: "before", account: FLEET_GATE_ACCOUNT, since: moved - 60_000 });
  live("after", 2, { id: "after", account: FLEET_GATE_ACCOUNT, since: moved + 1_000 });
  live("adopted", 3, { id: "adopted", account: FLEET_GATE_ACCOUNT });
  live("unknown", 4);
  live("by-hand", 5, { id: "by-hand", account: FLEET_GATE_ACCOUNT, since: moved + 1_000 }, false);
  const follow_ids = ["before", "after", "adopted", "unknown", "by-hand", "no-process"];
  const out = await h.switchAccount({ profile: "new", follow_ids, continue_blocked: false });
  expect(out.error).toBeUndefined();
  expect(h.events.filter((e) => e.startsWith("kill:")).sort()).toEqual(["kill:adopted", "kill:before", "kill:by-hand", "kill:unknown"]);
});

test("credentials never change until an in-flight launch reports ready", async () => {
  const h = harness(), boot = deferred();
  h.hooks.launch = async () => { await boot.promise; return true; };
  const launch = h.resume("reading-login", "", {}, undefined, "conv", "claude");
  await waitFor(() => h.events.includes("launch:reading-login:old"));
  const change = h.switchAccount({ profile: "new", continue_blocked: false });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(h.state.account).toBe("old");
  } finally { boot.resolve(); await Promise.all([launch, change]); }
  expect(h.state.account).toBe("new");
});

test("same-account recovery allows unrelated launches while excluding credential changes", async () => {
  const h = harness(), teardown = deferred();
  h.hooks.kill = async () => { await teardown.promise; };
  const recovery = h.switchAccount({ conversation_ids: ["recovering"], continue_blocked: false });
  let launched = false;
  let changed = false;
  await waitFor(() => h.events.includes("kill:recovering"));
  const launch = h.resume("unrelated", "", {}, undefined, "unrelated-conv", "claude").then(() => { launched = true; });
  let change: Promise<unknown> | undefined;
  try {
    await waitFor(() => launched, { timeoutMs: 1000 });
    expect(h.state.switchAcquires).toBe(0);
    change = h.switchAccount({ profile: "new", continue_blocked: false }).then(() => { changed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(changed).toBe(false);
    expect(h.state.account).toBe("old");
  } finally {
    teardown.resolve();
    await Promise.all([recovery, launch, change]);
  }
  expect(h.state.account).toBe("new");
});

test("production switch waits for Claude readiness and cleanup; queued Claude waits for teardown, Codex bypasses", async () => {
  const h = harness(), boot = deferred(), teardown = deferred();
  h.hooks.launch = async id => { if (id === "first") await boot.promise; return true; };
  h.hooks.swap = () => { expect(h.resumeInFlight.has("first")).toBe(false); };
  h.hooks.kill = async () => { await teardown.promise; };
  const first = h.resume("first", "", {}, undefined, "first-conv", "claude");
  await waitFor(() => h.events.includes("launch:first:old"));
  const change = h.switchAccount({ profile: "new", conversation_ids: ["first-conv"] });
  await waitFor(() => h.state.switchAcquires === 1);
  const queued = h.resume("queued", "", {}, undefined, "queued-conv", "claude");
  try {
    expect(await h.resume("codex", "", {}, undefined, "codex-conv", "codex")).toBe(true);
    expect(h.state.account).toBe("old");
    boot.resolve();
    await first;
    await waitFor(() => h.events.includes("kill:first-conv"));
    expect(h.events).not.toContain("launch:queued:new");
  } finally { boot.resolve(); teardown.resolve(); }
  expect((await change).error).toBeUndefined();
  expect(await queued).toBe(true);
  expect(h.events.indexOf("clear:first")).toBeLessThan(h.events.indexOf("swap:new"));
  expect(h.events.indexOf("enqueue:first-conv")).toBeLessThan(h.events.indexOf("launch:queued:new"));
});

test("production resume retains one reservation across account wait and cancelled park, forwarding launch intent unchanged", async () => {
  const h = harness(), parked = deferred();
  let cancels = 0, launches = 0;
  const opts = { userInitiated: true, model: "saved-model", effort: "high" };
  h.hooks.launch = async (...args) => {
    launches++;
    const forwarded = args[6] as { userInitiated?: boolean; model?: string; effort?: string };
    expect(forwarded.userInitiated).toBe(opts.userInitiated);
    expect(forwarded.model).toBe(opts.model);
    expect(forwarded.effort).toBe(opts.effort);
    return true;
  };
  h.resumeSessionCache.set("same", "owned-pane");
  h.expectedHibernationExits.set("same", true);
  h.hibernationInFlight.set("same", { cancel: () => { cancels++; }, done: parked.promise });
  const release = await h.gate.acquireSwitch();
  const first = h.resume("same", "", {}, "/saved/cwd", "conv", "claude", opts);
  const second = h.resume("same", "second", {}, "/saved/cwd", "conv", "claude", opts);
  try {
    await waitFor(() => h.state.resumeAcquires === 1);
    expect(h.resumeInFlight.has("same")).toBe(true);
    expect(cancels).toBe(0);
    release();
    await waitFor(() => cancels === 1);
    expect(launches).toBe(0);
    parked.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(launches).toBe(1);
    expect(cancels).toBe(1);
    expect(h.expectedHibernationExits.has("same")).toBe(false);
    expect(h.resumeInFlight.has("same")).toBe(false);
    expect(h.events.filter(e => e === "clear:same")).toHaveLength(1);
    expect(h.events).toContain("inject:second");
  } finally { release(); parked.resolve(); }
});

test("reservation invalidated during account wait cannot cancel a park or launch and releases its hold", async () => {
  const h = harness(), release = await h.gate.acquireSwitch();
  const newer = Promise.resolve(true);
  let cancels = 0;
  h.hibernationInFlight.set("old", { cancel: () => { cancels++; }, done: Promise.resolve() });
  const resume = h.resume("old", "", {}, undefined, "conv", "claude");
  try {
    await waitFor(() => h.state.resumeAcquires === 1);
    h.resumeInFlight.set("old", newer);
    release();
    expect(await resume).toBe(false);
    expect(h.resumeInFlight.get("old")).toBe(newer);
    expect(cancels).toBe(0);
    expect(h.events).toEqual([]);
    (await h.gate.acquireSwitch())();
  } finally { release(); }
});

for (const refusal of ["lifecycle", "owner"] as const) {
  test(`production resume rechecks ${refusal} after account wait`, async () => {
    const h = harness(), release = await h.gate.acquireSwitch();
    const resume = h.resume("waiting", "", {}, undefined, "conv", "claude");
    try {
      await waitFor(() => h.state.resumeAcquires === 1);
      if (refusal === "lifecycle") h.state.forbidden = true;
      else h.state.owner = "other-live-device";
      release();
      expect(await resume).toBe(false);
      expect(h.events).toEqual([]);
      expect(h.resumeInFlight.has("waiting")).toBe(false);
      (await h.gate.acquireSwitch())();
    } finally { release(); }
  });
}

for (const refusal of ["lifecycle", "owner", "reservation"] as const) {
  test(`production resume rechecks ${refusal} after waiting for park cancellation`, async () => {
    const h = harness(), parked = deferred();
    let cancels = 0;
    const newer = Promise.resolve(true);
    h.hibernationInFlight.set("parked", { cancel: () => { cancels++; }, done: parked.promise });
    h.expectedHibernationExits.set("parked", true);
    const resume = h.resume("parked", "", {}, undefined, "conv", "claude");
    try {
      await waitFor(() => cancels === 1);
      if (refusal === "lifecycle") h.state.forbidden = true;
      else if (refusal === "owner") h.state.owner = "other-live-device";
      else h.resumeInFlight.set("parked", newer);
      parked.resolve();
      expect(await resume).toBe(false);
      expect(h.events).toEqual([]);
      expect(h.expectedHibernationExits.has("parked")).toBe(true);
      expect(h.resumeInFlight.get("parked")).toBe(refusal === "reservation" ? newer : undefined);
      (await h.gate.acquireSwitch())();
    } finally { parked.resolve(); }
  });
}

test("a resume that waited on another asks again whether the session still belongs here", async () => {
  const h = harness();
  const answers: boolean[] = [];
  h.hooks.launch = async (...args) => {
    const claim = (args[6] as { claim: { mayStart(): Promise<boolean> } }).claim;
    answers.push(await claim.mayStart());
    h.state.owner = "other-live-device";
    answers.push(await claim.mayStart());
    return false;
  };
  await h.resume("moved", "", {}, undefined, "conv", "claude", { userInitiated: true });
  expect(answers).toEqual([true, false]);
});

test("an initial refusal does not wait for credentials, while explicit user resume retains its bypass", async () => {
  const h = harness(), release = await h.gate.acquireSwitch();
  h.state.forbidden = true;
  try {
    expect(await h.resume("forbidden", "", {}, undefined, "conv", "claude")).toBe(false);
    expect(h.state.resumeAcquires).toBe(0);
    expect(await h.resume("explicit", "", {}, undefined, "conv", "codex", { userInitiated: true })).toBe(true);
    expect(h.state.ownerReads).toBe(2);
  } finally { release(); }
});

for (const outcome of ["invalidated", "failure"] as const) {
  test(`post-hold owner lookup ${outcome} cannot launch or leak the hold`, async () => {
    const h = harness(), owner = deferred(), newer = Promise.resolve(true);
    h.hooks.ownerRead = async () => {
      if (h.state.ownerReads !== 2) return;
      await owner.promise;
      if (outcome === "failure") throw new Error("owner unavailable");
    };
    const resume = h.resume("waiting", "", {}, undefined, "conv", "claude");
    try {
      await waitFor(() => h.state.ownerReads === 2);
      if (outcome === "invalidated") h.resumeInFlight.set("waiting", newer);
      owner.resolve();
      if (outcome === "failure") await expect(resume).rejects.toThrow("owner unavailable");
      else expect(await resume).toBe(false);
      expect(h.events).toEqual([]);
      expect(h.resumeInFlight.get("waiting")).toBe(outcome === "invalidated" ? newer : undefined);
      (await h.gate.acquireSwitch())();
    } finally { owner.resolve(); }
  });
}

test("failed boot, failed swap and no-profile recovery all release the production gate", async () => {
  const h = harness();
  h.hooks.launch = async () => { throw new Error("boot failed"); };
  await expect(h.resume("bad", "", {}, undefined, "conv", "claude")).rejects.toThrow("boot failed");
  expect(h.resumeInFlight.has("bad")).toBe(false);
  h.hooks.swap = () => { throw new Error("swap failed"); };
  expect((await h.switchAccount({ profile: "bad", conversation_ids: ["conv"] })).error).toContain("swap failed");
  expect(h.events).not.toContain("kill:conv");
  const recovery = await h.switchAccount({ conversation_ids: ["conv"], continue_blocked: false });
  expect(JSON.parse(recovery.result!)).toMatchObject({ switched: null, killed: 1, continued: 0, queued: 0 });
  h.hooks.launch = async () => false;
  expect(await h.resume("failed", "", {}, undefined, "conv", "claude")).toBe(false);
  expect(h.events).not.toContain("clear:failed");
  (await h.gate.acquireSwitch())();
});

test("profile maintenance bypasses the switch hold, and continues waiting for room do not hold the gate", async () => {
  const h = harness(), release = await h.gate.acquireSwitch();
  try {
    for (const args of [{ save_as: "saved" }, { remove: "saved" }, { refresh_usage: true }]) {
      expect((await h.switchAccount(args)).error).toBeUndefined();
    }
    expect(h.state.switchAcquires).toBe(1);
  } finally { release(); }
  const result = JSON.parse((await h.switchAccount({ profile: "new", conversation_ids: ["first", "rest"] })).result!);
  expect(result).toMatchObject({ continued: 1, queued: 2 });
  (await h.gate.acquireSwitch())();
  expect(h.switchContinues.waiting).toEqual(["rest"]);
  h.state.now += QUEUE_START_SPACING_MS;
  expect(await h.switchContinues.drain()).toBe(1);
  expect(h.events).toContain("enqueue:rest");
});

test("a switch while a long queue drains goes through, and the waiting continues go out on the new account", async () => {
  const h = harness();
  const parked = Array.from({ length: 50 }, (_, i) => `p${i}`);
  await h.switchAccount({ profile: "a", conversation_ids: parked });
  for (let i = 0; i < 3; i++) { h.state.now += RESUME_BURST_SPACING_MS; await h.switchContinues.drain(); }
  expect(h.switchContinues.waiting.length).toBeGreaterThan(40);
  // The account runs dry mid-drain: a person's (or the loop's) switch is never refused.
  const moved = JSON.parse((await h.switchAccount({ profile: "b", conversation_ids: parked })).result!);
  expect(moved).toMatchObject({ switched: "b", queued: 0 });
  expect(moved.held_for).toBeUndefined();
  expect(h.state.account).toBe("b");
  const before = h.events.filter(e => e.startsWith("enqueue:")).length;
  h.state.now += RESUME_BURST_SPACING_MS;
  await h.switchContinues.drain();
  expect(h.events.filter(e => e.startsWith("enqueue:")).length).toBe(before + 1);
});

test("daemon wires one shared account gate without wrapping the Codex app-server", () => {
  expect(source.match(/const accountLifecycleGate = new AccountLifecycleGate\(\);/g)).toHaveLength(1);
  expect(switchSource).toContain("accountLifecycleGate.acquireSwitch()");
  expect(resumeSource).toContain("accountLifecycleGate.acquireResume(agentTypeHint)");
  expect(switchSource).not.toContain("markAppServerConversationResumable(");
  expect(resumeSource).not.toContain("markAppServerConversationResumable(");
  expect(resumeSource).not.toContain("new CodexAppServer(");
});

test("production resume releases the account gate at spawn, before the readiness poll", () => {
  const inner = functionBlock(source, "autoResumeSessionInner").text;
  const spawned = inner.indexOf("onProcessSpawned");
  const grace = inner.indexOf("CLAUDE_SPAWN_CREDENTIAL_GRACE_MS");
  const poll = inner.indexOf("Poll for agent readiness");
  expect(spawned).toBeGreaterThan(0);
  expect(grace).toBeGreaterThan(spawned);
  expect(poll).toBeGreaterThan(grace);
  expect(source).toContain("export const CLAUDE_SPAWN_CREDENTIAL_GRACE_MS");
  expect(resumeSource).toContain("onProcessSpawned:");
});

// ct-113255: about thirty switches in an hour each re-continued the same ~250
// sessions, answered ones included, with nothing asking the machine for room.
test("overlapping switches continue each parked session once, none that finished, and no more than room allows", async () => {
  const h = harness();
  const parked = ["p0", "p1", "p2", "p3", "p4", "p5"];
  const finished = ["f0", "f1", "f2", "f3"];
  for (const id of finished) h.state.parks.set(id, { owed: false, why: "turn finished" });
  // The server still lists every one of them: its park flag outlives the answer.
  const listed = [...parked, ...finished];
  const enqueued = () => h.events.filter(e => e.startsWith("enqueue:")).map(e => e.slice("enqueue:".length));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));

  const switches = [
    h.switchAccount({ profile: "acct2", conversation_ids: listed }),
    h.switchAccount({ profile: "acct2", conversation_ids: listed }),
  ];
  for (const s of await Promise.all(switches)) expect(s.error).toBeUndefined();
  await flush();

  // (b) a finished session is neither torn down nor continued.
  for (const id of finished) {
    expect(h.events).not.toContain(`kill:${id}`);
    expect(enqueued()).not.toContain(id);
  }
  // (c) the machine had room for one start at this moment.
  expect(enqueued().length).toBeLessThanOrEqual(1);

  // Room comes back one start per spacing window, except while memory is short.
  for (let step = 1; step <= 3 * parked.length && enqueued().length < parked.length; step++) {
    h.state.now += QUEUE_START_SPACING_MS;
    const short = step === 2;
    h.state.sample = { ...h.state.sample, memoryAvailable: short ? 4 * GB : 40 * GB };
    const before = enqueued().length;
    await h.switchContinues.drain();
    expect(enqueued().length - before).toBeLessThanOrEqual(short ? 0 : 1);
  }

  // (a) every parked session was continued, exactly once.
  expect([...enqueued()].sort()).toEqual(parked);
  expect(h.switchContinues.waiting).toEqual([]);
});

test("a switch leaves a session with a live timer running, then restarts and continues it once the timer ends", async () => {
  const h = harness();
  h.state.held.set("timer", "local-timer");
  const out = await h.switchAccount({ profile: "new", conversation_ids: ["timer", "safe"] });
  // The queue owns the held one too, which is what admission "room" tells the server's backup.
  expect(JSON.parse(out.result!)).toMatchObject({ held: 1, killed: 1, continued: 1, queued: 2, admission: "room" });
  expect(h.events).toContain("enqueue:safe");
  expect(h.switchContinues.waiting).toEqual(["timer"]);
  h.state.now += HELD_RECHECK_MS;
  await h.switchContinues.drain();
  expect(h.events).not.toContain("kill:timer");
  h.state.held.delete("timer");
  h.state.now += HELD_RECHECK_MS;
  await h.switchContinues.drain();
  expect(h.events.slice(-2)).toEqual(["kill:timer", "enqueue:timer"]);
  expect(h.switchContinues.waiting).toEqual([]);
});

const LIMIT_DIALOG_PANE = [
  "  ⎿  You've hit your weekly limit · resets Oct 5 at 3pm (America/New_York)",
  "✻ Cooked for 8m 31s · done 8:00 AM · 1 shell still running",
  "▔".repeat(120),
  "   What do you want to do?",
  "   ❯ 1. Stop and wait for limit to reset",
  "     2. Wait here, then continue automatically at Oct 5 at 3pm",
  "     3. Switch to usage credits",
  "   Enter to confirm · Esc to cancel",
].join("\n");

// restartForAccountSwitch and accountSwitchHold on a session in a terminal, with no SDK host.
test("a claude in a terminal restarts on a switch unless its process holds work or its turn still runs", async () => {
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
    ["terminalTurnStopped", "accountSwitchHold", "restartForAccountSwitch"].map((name) => functionBlock(source, name).text.replace("export ", "")).join("\n"));
  const killed: string[] = [];
  const started = new Date(1_800_000_000_000).toString();
  const row = (type: string, message: object, extra = {}) => JSON.stringify({ type, message: { role: type, ...message }, ...extra }) + "\n";
  const limit = row("assistant", { content: [{ type: "text", text: "You've hit your limit" }] }, { isApiErrorMessage: true });
  const command = row("assistant", { stop_reason: "tool_use", content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "sleep 600" } }] });
  let work: string | null = null, running = true, tail = limit, pane: string | null = null, screen = "", size = 1, onScan = () => {};
  const restart = new Function("d", `with (d) { ${code}; return restartForAccountSwitch; }`)({
    claudeSdkBackend: null, productionHibernationIo: { deliveryActive: () => false }, Date, Number,
    fs: { statSync: () => ({ size, mtimeMs: 1 }) }, knownAgentStatus: () => "idle", isPidAlive: () => running,
    readFileTailSync: () => tail, jsonlTailApiError: (text: string) => text.includes("isApiErrorMessage") ? "limit" : null, classifyTranscriptTail, limitDialogOnPane, validateTmuxTarget: () => true,
    findTmuxPaneForTty: async () => pane, tmuxExec: async () => ({ stdout: screen }),
    findSessionProcess: async () => (running ? { pid: 7, tty: "ttys1" } : null),
    findSessionFile: () => ({ path: "/t.jsonl", agentType: "claude" }),
    snapshotProcessTableAsync: async () => [{ pid: 7, startedAt: started }],
    inProcessWorkRefusal: async (_id: string, _file: string, since: number) => { expect(since).toBe(1_800_000_000_000); onScan(); return work; },
    killConversationBackends: async (conv: string, fate: string, session: string, retire: boolean, opts: { ready: () => boolean }) => {
      expect([fate, retire]).toEqual(["continues", false]); // its own tmux programs and its worktree stay
      if (!opts.ready()) return { result: "not_ready" };
      killed.push(`${conv}:${session}`); return { result: running ? "killed_sigkill" : "no_process" }; },
  }) as (conv: string, session: string) => Promise<{ stopped: boolean; held?: string }>;
  expect(await restart("c", "s")).toEqual({ stopped: true });
  work = "open-background-work";
  expect(await restart("c", "s")).toEqual({ stopped: false, held: "open-background-work" });
  work = null;
  // A command in the foreground: kept, in a pane or not.
  tail = command;
  expect(await restart("c", "s")).toEqual({ stopped: false, held: "mid-turn" });
  pane = "work:0.0"; screen = "⏺ Bash(sleep 600)\n  ⎿  Running…\n";
  expect(await restart("c", "s")).toEqual({ stopped: false, held: "mid-turn" });
  // The same transcript under a limit dialog is a stopped turn.
  screen = LIMIT_DIALOG_PANE;
  expect(await restart("c", "s")).toEqual({ stopped: true });
  // Someone continued it while its transcript was being read.
  onScan = () => { size++; };
  expect(await restart("c", "s")).toEqual({ stopped: false, held: "evidence-changed" });
  onScan = () => {};
  running = false;
  expect(await restart("c", "s")).toEqual({ stopped: false });
  expect(killed).toEqual(["c:s", "c:s", "c:s"]);
});
