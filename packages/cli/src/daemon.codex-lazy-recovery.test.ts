import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CodexRecoveryQueue } from "./codexRecoveryQueue";
import { functionBlock } from "./test-helpers/sourceRegion";

const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
  ["readyCodexAppServer", "settleCodexMain", "rehydratePersistedAppServerThreads"].map((name) => functionBlock(source, name).text).join("\n"),
);

type Server = { running: boolean; [key: string]: unknown };
function fixture(opts: {
  select?: (conversationId: string) => unknown;
  /** The server a conversation's live thread runs in, as the pool says (default: what select picks). */
  serverFor?: (conversationId: string, live: Map<string, string>) => unknown;
  adopted?: boolean;
  adoptedVerdict?: { keep: boolean; error?: string };
  pin?: { id: string; home: "machine" | "profile" };
  loginChanged?: boolean;
  /** Profile servers the pool holds (default: one when the test brings a profile server or a pin). */
  profileServers?: number;
  /** Fields the server's lifecycle answer carries for a conversation (a killed one: inboxKilledAt). */
  lifecycle?: (conversationId: string) => Record<string, unknown>;
} = {}) {
  const saved = new Map<string, { threadId: string; activeTurnId?: string; profile?: { id: string; home: "machine" | "profile" } }>();
  for (let i = 0; i < 50; i++) saved.set(`conversation-${i}`, { threadId: `thread-${i}` });
  const live = new Map<string, string>();
  const resumed: string[] = [];
  const queried: string[] = [];
  const selected: string[] = [];
  const errors: unknown[] = [];
  const order: string[] = [];
  const registered: Array<[string, string]> = [];
  const appServerRecoveryRetryAt = new Map<string, number>();
  let persisted = 0;
  let functions: { ready: (id: string) => Promise<unknown>; recover: (requested?: ReadonlySet<string>) => Promise<void> };
  const queue = new CodexRecoveryQueue((requested) => functions.recover(requested), () => {}, (error) => errors.push(error));
  // What the pool knows: a selection that picks a profile's server binds the conversation to it, as selectCodexServer does.
  const pins = new Map<string, { id: string; home: "machine" | "profile" }>();
  const bound = new Map<string, unknown>();
  let loginReads = 0;
  const pool = {
    all: () => Array.from({ length: opts.profileServers ?? (opts.select || opts.pin ? 1 : 0) }, () => ({})),
    pinOf: (id: string) => opts.pin ?? pins.get(id),
    serverOf: (id: string) => ((opts.pin ?? pins.get(id))?.home === "profile" ? (opts.serverFor ? opts.serverFor(id, live) : bound.get(id)) : undefined),
  };
  const deps = {
    codexAppServerInstance: {
      running: true,
      restartIfAuthChanged: async () => { order.push("restart"); },
      loginChanged: () => { loginReads++; return opts.loginChanged ?? false; },
      threadResume: async ({ threadId }: { threadId: string }) => {
        resumed.push(threadId);
        return { thread: { id: threadId }, sandbox: { type: "readOnly" } };
      },
    },
    // No profile server in these fixtures: the machine's own server serves every conversation.
    selectCodexServerFor: async (conversationId: string) => {
      selected.push(conversationId);
      const picked = opts.select?.(conversationId);
      if (picked) { pins.set(conversationId, { id: "work", home: "profile" }); bound.set(conversationId, picked); }
      return picked ?? deps.codexAppServerInstance;
    },
    codexServerFor: (conversationId: string) => pool.serverOf(conversationId) || deps.codexAppServerInstance,
    codexProfilePool: pool,
    reconcileCodexProfileServers: async () => { order.push("reconcile"); },
    adoptedFromOtherHome: async () => opts.adoptedVerdict ?? { keep: opts.adopted ?? false },
    isMissingAppServerThreadError: (err: unknown) => /thread not found|no rollout found/i.test(err instanceof Error ? err.message : String(err)),
    forgetPersistedAppServerConversation: (id: string) => { saved.delete(id); },
    sendAgentStatus: () => {},
    appServerShuttingDown: false,
    persistedAppServerThreads: saved,
    appServerConversations: live,
    appServerThreads: new Map(),
    appServerRecoveryRetryAt,
    appServerRecoveringThreads: new Set(),
    pendingAgentSwitches: new Set(),
    codexRecoveryQueue: queue,
    syncServiceRef: {
      getConversationLifecycle: async (id: string) => {
        queried.push(id);
        return { hideStateKnown: true, agentType: "codex", status: "active", hasPendingMessages: false, ...opts.lifecycle?.(id) };
      },
      getConversationOwnerInfo: async () => ({ ownerDeviceId: "local" }),
      registerManagedSession: async (threadId: string, _pid: number, _tmux: undefined, conversationId: string) => {
        registered.push([threadId, conversationId]);
      },
    },
    logConvexFailure: (error: unknown) => errors.push(error),
    conversationUsesCodexAppServer: (type: string) => type === "codex",
    activeConfig: {},
    resolveCodexPermissionDefaults: () => ({ approvalPolicy: "never" }),
    codexResumeParams: (record: unknown) => record,
    registerAppServerConversation: (id: string, threadId: string) => live.set(id, threadId),
    ensureManagedSessionHeartbeat: () => {},
    recoverCodexTurn: async () => "none",
    findActiveTurnForThread: () => undefined,
    deviceId: () => "local",
    persistAppServerThreadRegistrations: () => { persisted++; },
    log: () => {},
    logError: (_message: string, error: unknown) => errors.push(error),
  };
  const all = new Function(...Object.keys(deps), code + "\nreturn { ready: readyCodexAppServer, settle: settleCodexMain, recover: rehydratePersistedAppServerThreads };")(...Object.values(deps));
  functions = all;
  return { ...functions, settle: all.settle as () => Promise<unknown>, pins, loginReads: () => loginReads, main: deps.codexAppServerInstance as Server, order, saved, live, resumed, queried, selected, errors, queue, registered, appServerRecoveryRetryAt, persisted: () => persisted };
}

test("daemon boot leaves 50 idle saved Codex threads cold without querying or spawning them", async () => {
  const f = fixture();
  f.queue.request(true);
  await f.queue.wait();
  expect(f.resumed).toEqual([]);
  expect(f.queried).toEqual([]);
  expect(f.saved.size).toBe(50);
  expect(f.errors).toEqual([]);
});

test("delivery restores its saved thread on demand and a repeated delivery reuses it", async () => {
  const f = fixture();
  await f.ready("conversation-12");
  await f.ready("conversation-12");
  expect(f.resumed).toEqual(["thread-12"]);
  expect(f.live.get("conversation-12")).toBe("thread-12");
  // The server row naming the thread is re-registered: status writes and lines
  // the agent posts resolve to their conversation only through it.
  expect(f.registered).toEqual([["thread-12", "conversation-12"]]);
  expect(f.saved.size).toBe(50);
  expect(f.errors).toEqual([]);
});

test("daemon boot still restores an interrupted active turn without a new delivery", async () => {
  const f = fixture();
  f.saved.get("conversation-8")!.activeTurnId = "interrupted";
  f.queue.request(true);
  await f.queue.wait();
  expect(f.resumed).toEqual(["thread-8"]);
  expect(f.errors).toEqual([]);
});

function profileServer(resume: (threadId: string) => unknown = (threadId) => ({ thread: { id: threadId }, sandbox: { type: "readOnly" } })) {
  const resumed: string[] = [];
  return { running: true, resumed, restartIfAuthChanged: async () => false, threadResume: async ({ threadId }: { threadId: string }) => { resumed.push(threadId); return resume(threadId); } };
}

test("a saved profile thread resumes on its profile's server and never on the machine's own", async () => {
  const profile = profileServer();
  const f = fixture({ select: (id) => (id === "conversation-3" ? profile : undefined) });
  f.saved.get("conversation-3")!.profile = { id: "work", home: "profile" };
  await f.ready("conversation-3");
  await f.ready("conversation-4");
  expect(profile.resumed).toEqual(["thread-3"]);
  expect(f.resumed).toEqual(["thread-4"]);
  expect(f.errors).toEqual([]);
});

test("a profile's saved thread is brought back while the machine's own server is stopped, and the machine's own threads wait for it", async () => {
  const profile = profileServer();
  const f = fixture({ select: (id) => (id === "conversation-3" ? profile : undefined) });
  f.saved.get("conversation-3")!.profile = { id: "work", home: "profile" };
  f.main.running = false; // the machine's own server is restarting
  await f.ready("conversation-3");
  await f.ready("conversation-4");
  expect(profile.resumed).toEqual(["thread-3"]);
  expect(f.live.get("conversation-3")).toBe("thread-3"); // live: a run that takes the thread up is not refused
  expect(f.resumed).toEqual([]);
  expect(f.live.has("conversation-4")).toBe(false);
  expect(f.errors).toEqual([]); // the machine's own thread is left silently, not failed
  f.main.running = true;
  f.queue.request(true);
  await f.queue.wait();
  await f.ready("conversation-4");
  expect(f.resumed).toEqual(["thread-4"]);
});

test("a killed conversation with a saved turn is dropped before any server is chosen for it, and a server that would fail to start costs nothing", async () => {
  const f = fixture({ select: () => { throw new Error("the profile's server cannot start"); }, lifecycle: (id) => (id === "conversation-3" ? { inboxKilledAt: 1 } : {}) });
  f.saved.get("conversation-3")!.profile = { id: "work", home: "profile" };
  f.saved.get("conversation-3")!.activeTurnId = "interrupted";
  f.queue.request(true);
  await f.queue.wait();
  expect(f.saved.has("conversation-3")).toBe(false); // forgotten, as before
  expect(f.selected).toEqual([]); // no home settled, no server started for it
  expect(f.errors).toEqual([]); // no status written, no session error every 30 seconds
  expect(f.appServerRecoveryRetryAt.has("conversation-3")).toBe(false);
});

test("with the machine's own server stopped nothing is read or settled for its threads, and a profile thread is looked at as it always was", async () => {
  const f = fixture({ select: (id) => (id === "conversation-3" ? profileServer() : undefined), lifecycle: () => ({ inboxKilledAt: 1 }) });
  f.saved.get("conversation-3")!.profile = { id: "work", home: "profile" };
  for (const id of ["conversation-3", "conversation-8"]) f.saved.get(id)!.activeTurnId = "interrupted";
  f.main.running = false;
  f.queue.request(true);
  await f.queue.wait();
  expect(f.queried).toEqual(["conversation-3", "conversation-3"]); // the profile thread's lifecycle only; the machine's own thread is not read
  expect(f.saved.has("conversation-8")).toBe(true); // and not forgotten meanwhile
  expect(f.selected).toEqual([]);
  expect(f.errors).toEqual([]);
});

test("an interrupted turn on the machine's own server waits for it without an error while it is stopped", async () => {
  const f = fixture();
  f.saved.get("conversation-8")!.activeTurnId = "interrupted";
  f.main.running = false;
  f.queue.request(true);
  await f.queue.wait();
  expect(f.resumed).toEqual([]);
  expect(f.errors).toEqual([]);
  f.main.running = true;
  f.queue.request(true);
  await f.queue.wait();
  expect(f.resumed).toEqual(["thread-8"]);
});

test("the machine's server is only restarted under a login after the profile servers were brought in step with it", async () => {
  const profile = profileServer();
  const f = fixture({ select: (id) => (id === "conversation-3" ? profile : undefined), loginChanged: true });
  await f.ready("conversation-4");
  expect(f.order).toEqual(["reconcile", "restart"]);
  // A profile's own server never triggers it: that is not the grant that just moved.
  f.order.length = 0;
  await f.ready("conversation-3");
  expect(f.order).toEqual([]);
});

test("a delivery to the machine's server whose login did not change reconciles nothing, so a profile's live turn is left alone", async () => {
  const f = fixture({ loginChanged: false });
  await f.ready("conversation-4");
  expect(f.order).toEqual(["restart"]);
});

test("a thread recovered into its profile's server by the restart is delivered to that server, not to the machine's", async () => {
  const profile = profileServer();
  let selected = 0;
  // The machine's login moved to another account: main is selected first, then recovery resumes the thread in its profile's home.
  const f = fixture({
    select: () => (selected++ === 0 ? undefined : profile),
    serverFor: (id, live) => (id === "conversation-7" && live.has(id) ? profile : undefined),
    pin: { id: "work", home: "profile" },
  });
  f.saved.get("conversation-7")!.profile = { id: "work", home: "machine" };
  const target = await f.ready("conversation-7");
  expect(target).toBe(profile);
  expect(profile.resumed).toEqual(["thread-7"]);
  expect(f.resumed).toEqual([]);
});

test("a delivery whose thread's server is not running gets none", async () => {
  const profile = { ...profileServer(), running: false };
  const f = fixture({ select: () => undefined, serverFor: () => profile, pin: { id: "work", home: "profile" } });
  expect(await f.ready("conversation-2")).toBeNull();
});

test("a profile whose account moved between homes keeps its record, now pointing at the home it resumed in", async () => {
  const f = fixture({ pin: { id: "work", home: "machine" } });
  f.saved.get("conversation-5")!.profile = { id: "work", home: "profile" };
  const before = f.persisted();
  await f.ready("conversation-5");
  expect(f.saved.get("conversation-5")!.profile).toEqual({ id: "work", home: "machine" });
  expect(f.persisted()).toBe(before + 1);
});

test("a thread its server calls missing is kept for a retry when the account's other home holds it", async () => {
  const gone = () => { throw new Error("no rollout found for thread id thread-6"); };
  const kept = fixture({ select: () => profileServer(gone), adopted: true });
  await kept.ready("conversation-6");
  expect(kept.saved.has("conversation-6")).toBe(true);
  expect(kept.appServerRecoveryRetryAt.has("conversation-6")).toBe(true);
  expect(kept.live.has("conversation-6")).toBe(false);

  const lost = fixture({ select: () => profileServer(gone), adopted: false });
  await lost.ready("conversation-6");
  expect(lost.saved.has("conversation-6")).toBe(false);
});

test("a resume that works ends a run of misses, so a later miss counts from one again", async () => {
  const f = fixture();
  (f.saved.get("conversation-7") as { adoptMisses?: number }).adoptMisses = 2;
  await f.ready("conversation-7");
  expect(f.live.get("conversation-7")).toBe("thread-7");
  expect((f.saved.get("conversation-7") as { adoptMisses?: number }).adoptMisses).toBeUndefined();
  // A turn the thread accepts ends the run the same way.
  expect(source.includes("await readyServer.turnStart({ threadId: appServerThreadId, input });\n        delete persistedAppServerThreads.get(conversationId)?.adoptMisses;")).toBe(true);
});

test("a profile's server stopped while its delivery waits is none, never the machine's own login", async () => {
  const profile = { ...profileServer(), restartIfAuthChanged: async () => { f.pins.delete("fresh-9"); } }; // reconcile found the profile gone, or its home moved
  const f = fixture({ select: (id) => (id === "fresh-9" ? profile : undefined) });
  expect(await f.ready("fresh-9")).toBeNull();
  expect(f.resumed).toEqual([]);
});

test("a profile that became the machine's login while its delivery waited is served by the machine's server, which is its home now", async () => {
  const profile = { ...profileServer(), restartIfAuthChanged: async () => { f.pins.set("fresh-9", { id: "work", home: "machine" }); } };
  const f = fixture({ select: (id) => (id === "fresh-9" ? profile : undefined) });
  expect(await f.ready("fresh-9")).toBe(f.main);
});

test("a conversation with no profile is never refused because of the pool, and a saved thread recovered meanwhile stays on its own server", async () => {
  const f = fixture({ profileServers: 1 });
  expect(await f.ready("conversation-4")).toBe(f.main);
});

test("every path to the machine's server settles through one step: a moved profile's server stops before main restarts, whoever asked", async () => {
  const f = fixture({ loginChanged: true, profileServers: 1 });
  await f.settle(); // what a start under another profile runs before it gets a server of its own
  expect(f.order).toEqual(["reconcile", "restart"]);
  f.order.length = 0;
  await f.ready("conversation-4");
  expect(f.order).toEqual(["reconcile", "restart"]);
});

test("with no profile server running the login is read once per delivery, and nothing is reconciled", async () => {
  const f = fixture({ loginChanged: true, profileServers: 0 });
  await f.ready("conversation-4");
  expect(f.order).toEqual(["restart"]);
  expect(f.loginReads()).toBe(0);
});

test("a thread let go after its rollout kept being missed is forgotten, not retried", async () => {
  const gone = () => { throw new Error("no rollout found for thread id thread-6"); };
  const f = fixture({ select: () => profileServer(gone), adoptedVerdict: { keep: false, error: "stuck" } });
  await f.ready("conversation-6");
  expect(f.saved.has("conversation-6")).toBe(false);
  expect(f.appServerRecoveryRetryAt.has("conversation-6")).toBe(false);
});

// The fast path of selectCodexServerFor: nothing is imported for a live thread while no profile server runs.
const selectCode = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(source, "selectCodexServerFor").text);

function selecting(pool: { all: () => unknown[] } | null) {
  const main = { running: true };
  const deps = { codexProfilePool: pool, appServerConversations: new Map([["live", "thread"]]), codexAppServerInstance: main };
  const select = new Function(...Object.keys(deps), selectCode + "\nreturn selectCodexServerFor;")(...Object.values(deps)) as (id: string) => Promise<unknown>;
  return { select, main };
}

test("a live thread stays on the machine's server without loading the profile modules while the pool holds no server, even once a plain selection made the pool", async () => {
  for (const pool of [null, { all: () => [] }]) {
    const { select, main } = selecting(pool);
    expect(await select("live")).toBe(main);
  }
});

test("with a profile server running, a live thread is looked up in the pool and not assumed to be the machine's", async () => {
  const { select } = selecting({ all: () => [{}] });
  // The pool path imports the profile modules, which a bare function body cannot resolve: reaching it is the point.
  await expect(select("live")).rejects.toThrow();
});

test("a profile start settles the machine's server through the same step as a delivery", () => {
  expect(source.includes("settleMain: settleCodexMain,")).toBe(true);
});

test("a pending message hands the profile it carries to its delivery, ahead of the delivery, for a Codex conversation only", () => {
  const note = source.indexOf('(await import("./codexProfileLaunch.js")).noteCodexProfileOfMessage(msg.conversation_id, msg)');
  expect(note).toBeGreaterThan(0);
  expect(source.slice(source.lastIndexOf("\n", note), note)).toContain('msg.conversation_codex_profile !== undefined && (agentType ?? "codex") === "codex"');
  expect(note).toBeLessThan(source.indexOf("attempt = deliverMessage(", note));
});

test("the usage probe reads a profile with a pool server through that server instead of starting its own", () => {
  expect(source).toContain("onLoginSettled: reconcileCodexProfileServers, pooled: (name) => codexProfilePool?.rateLimitReader(name) }");
});
