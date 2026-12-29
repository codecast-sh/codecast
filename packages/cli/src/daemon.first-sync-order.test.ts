// What a daemon does between its start and the first Vault poll that answers:
// no transcript text leaves, nothing moves on, and afterwards every message
// arrives once and in order. Every value is made up.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeRetryOperation, findSessionFile, keepsUnsentTranscript, processSessionFile, repairAndResumeSession, startRetriesOnceSettled, TEST_SCRATCH_DIRNAME, vaultWaitBlock } from "./daemon.js";
import { startKnownValueRedaction, stopKnownValueRedaction, whenVaultSettled } from "./knownValueRedaction.js";
import { cancelUndeliverable, LateAnswerError } from "./lateAnswer.js";
import { reportMemoryKill } from "./memoryScope.js";
import { handlePermissionRequest } from "./permissionHandler.js";
import { ownLines, queuedForVault } from "./ownMessages.js";
import { tellContextKept } from "./planMenu.js";
import { getPosition } from "./positionTracker.js";
import { RetryQueue } from "./retryQueue.js";
import { vaultRedactionSource } from "./secrets/redactionSource.js";
import { SyncService } from "./syncService.js";
import { redactFrame } from "./terminal/paneStream.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { digestFeed } from "./test-helpers/vaultFeed.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const daemonDir = process.env.CODECAST_DIR!; // the run's own scratch folder, which daemon.ts read when it loaded
const isolated = isolateCodecastDir("daemon-first-sync-");
const base = fs.mkdtempSync(path.join(os.tmpdir(), TEST_SCRATCH_DIRNAME + "-first-sync-"));
afterEach(() => stopKnownValueRedaction());
afterAll(() => { isolated.restore(); fs.rmSync(base, { recursive: true, force: true }); });

const VALUE = "made-up-Order-72kd19";
const SID = "7d0c3f2e-1111-4222-8333-94fb0c1d2e3f";

/** A daemon's store whose Vault is down until `vault.up`. */
function start(vault: { up: boolean }) {
  const fetch = (async (url: string) => {
    if (!vault.up) throw new TypeError("offline");
    return Response.json(url.endsWith("version") ? { version: "1" } : digestFeed("1", [{ name: "demo", value: VALUE }]));
  }) as unknown as typeof globalThis.fetch;
  startKnownValueRedaction({
    home: path.join(base, "home"), configDir: path.join(base, "config"), env: () => ({}), settle: { retryMs: 5 },
    vault: vaultRedactionSource({ endpoint: () => ({ siteUrl: "https://b.test", apiToken: "t" }), fetch }),
  });
}

/** A real SyncService over a client that records what reaches the server. */
function server() {
  const calls: Array<{ fn: string; args: any }> = [];
  const service = new SyncService({ convexUrl: "https://b.test", authToken: "t", userId: "u" });
  (service as any).client = {
    mutation: async (fn: string, args: any) => {
      calls.push({ fn, args: structuredClone(args) });
      if (fn === "conversations:createConversation") return "conv1";
      if (fn === "messages:addMessages") return { inserted: args.messages.length, ids: args.messages.map((_: unknown, i: number) => String(i)) };
      return true;
    },
    query: async () => null,
  };
  const sent = () => calls.filter((c) => c.fn === "messages:addMessages").flatMap((c) => c.args.messages.map((m: any) => m.content as string));
  return { service, calls, sent };
}

function transcript(name: string) {
  const cwd = path.join(base, name);
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, `${SID}.jsonl`);
  const say = (from: number, to: number) => {
    for (let i = from; i <= to; i++) fs.appendFileSync(file, JSON.stringify({
      type: i % 2 ? "user" : "assistant", cwd, sessionId: SID, uuid: `m${i}`, parentUuid: i > 1 ? `m${i - 1}` : null,
      timestamp: new Date(Date.UTC(2026, 11, 26, 10, 0, i)).toISOString(),
      message: { role: i % 2 ? "user" : "assistant", ...(i % 2 ? {} : { stop_reason: "end_turn" }), content: [{ type: "text", text: `line ${i} ${VALUE}` }] },
    }) + "\n");
  };
  return { cwd, file, say };
}
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1} [redacted:known:demo]`);
const queueIn = (name: string) => new RetryQueue({ persistPath: path.join(base, `${name}-queue.json`), droppedPath: path.join(base, `${name}-dropped.json`), initialDelayMs: 1, maxDelayMs: 5, maxAttempts: 3, persistDebounceMs: 0 });
const pass = (t: ReturnType<typeof transcript>, service: SyncService, queue: RetryQueue, cache = {}) =>
  processSessionFile(t.file, SID, "/nowhere/demo", service, "u", undefined, cache, queue, {}, {}, () => {});

describe("until the first Vault poll answers", () => {
  test("a transcript stays unread through a long wait and a restart, then arrives once and in order", async () => {
    const t = transcript("restart");
    const { service, calls, sent } = server();
    const vault = { up: false };
    t.say(1, 4);
    start(vault);
    void pass(t, service, queueIn("restart-1"));
    await Bun.sleep(80);
    t.say(5, 8);
    await Bun.sleep(80);
    expect(calls).toEqual([]);
    expect(getPosition(t.file)).toBe(0);

    stopKnownValueRedaction(); // the daemon restarts
    start(vault);
    const cache = {};
    const queue = queueIn("restart-2");
    const next = [pass(t, service, queue, cache), pass(t, service, queue, cache)];
    await Bun.sleep(80);
    expect(calls).toEqual([]);
    expect(getPosition(t.file)).toBe(0);

    vault.up = true;
    await Promise.all(next);
    await pass(t, service, queue, cache);
    expect(sent()).toEqual(lines(8));
    expect(JSON.stringify(calls)).not.toContain(VALUE);
    expect(getPosition(t.file)).toBe(fs.statSync(t.file).size);
    queue.stop();
  }, 60_000);

  test("messages no file holds wait on disk without a failed try, and survive a restart", async () => {
    const vault = { up: false };
    start(vault);
    const { service, calls, sent } = server();
    const deps = (queue: RetryQueue) => ({ syncService: service, conversationCache: {}, pendingMessages: {}, retryQueue: queue, updateState: () => {} });
    let queue = queueIn("own");
    void startRetriesOnceSettled(queue, (op) => executeRetryOperation(op, deps(queue)));
    for (let i = 1; i <= 3; i++) expect(queuedForVault({ conversationId: "conv1", messages: [{ messageUuid: `q${i}`, role: "assistant", content: `line ${i} ${VALUE}`, timestamp: i }] }, queue)).toBe(true);
    await Bun.sleep(80);
    expect(calls).toEqual([]);
    expect(queue.getPendingOperations().map((op) => op.attempts)).toEqual(queue.getPendingOperations().map(() => 0));
    queue.persistNow();
    queue.stop();

    stopKnownValueRedaction(); // the daemon restarts
    start(vault);
    queue = queueIn("own");
    void startRetriesOnceSettled(queue, (op) => executeRetryOperation(op, deps(queue)));
    await Bun.sleep(80);
    expect(calls).toEqual([]);
    vault.up = true;
    await pollUntil(() => sent().length >= 3, "the queued messages arrive");
    expect(sent()).toEqual(lines(3));
    expect(queuedForVault({ conversationId: "conv1", messages: [] }, queue)).toBe(false);
    queue.stop();
  }, 60_000);

  test("a repair leaves a transcript whose lines the server lacks as it is", async () => {
    const real = { home: process.env.HOME, fetch: globalThis.fetch };
    const home = path.join(base, "repair-home");
    const dir = path.join(home, ".claude", "projects", "-nowhere-demo");
    fs.mkdirSync(dir, { recursive: true });
    const t = transcript("repair");
    t.say(1, 6);
    const file = path.join(dir, `${SID}.jsonl`);
    // Its folder is gone, so the plain resume stops before it starts an agent.
    const text = fs.readFileSync(t.file, "utf8").replaceAll(t.cwd, "/nowhere/demo");
    const config = path.join(daemonDir, "config.json");
    fs.writeFileSync(config, JSON.stringify({ convex_url: "https://b.test", auth_token: "t", user_id: "u" }));
    let exports = 0;
    let stored = [{ role: "user", content: "line 1", timestamp: 1, message_uuid: "m1" }];
    try {
      process.env.HOME = home;
      globalThis.fetch = (async (url: string) => {
        if (!String(url).endsWith("/cli/export")) return Response.json({});
        exports++;
        return Response.json({ conversation: { id: "conv1", title: "demo", session_id: SID, agent_type: "claude_code", project_path: t.cwd }, messages: stored, done: true });
      }) as unknown as typeof globalThis.fetch;
      const vault = { up: false };
      start(vault);
      findSessionFile("0a0a0a0a-1111-4222-8333-94fb0c1d2e3f"); // builds the index, which then does not know the file
      fs.writeFileSync(file, text);
      const { service, sent } = server();
      const waiting = processSessionFile(file, SID, "/nowhere/demo", service, "u", undefined, {}, queueIn("repair"), {}, {}, () => {});
      await Bun.sleep(30);
      const resumed = await repairAndResumeSession(SID, "", {}, undefined, "conv1");
      expect(fs.readFileSync(file, "utf8")).toBe(text);
      expect({ exports, resumed }).toEqual({ exports: 0, resumed: false });
      expect(fs.readdirSync(dir)).toEqual([`${SID}.jsonl`]);
      expect(getPosition(file)).toBe(0);

      vault.up = true;
      await whenVaultSettled();
      expect(await keepsUnsentTranscript(SID)).toBe(true); // loaded, but its lines are still on their way
      await waiting;
      expect(sent()).toEqual(lines(6));
      expect(await keepsUnsentTranscript(SID)).toBe(false);
      stored = [];
      await repairAndResumeSession(SID, "", {}, undefined, "conv1");
      expect(exports).toBe(1); // and a repair reads the server's copy again
    } finally {
      process.env.HOME = real.home;
      globalThis.fetch = real.fetch;
      fs.rmSync(config, { force: true });
    }
  }, 60_000);

  test("a card that waited goes out only while its prompt is still open", async () => {
    const vault = { up: false };
    start(vault);
    const { service, calls } = server();
    (service as any).getPermissionDecision = async () => ({ status: "approved" });
    const card = (open: boolean) => handlePermissionRequest(service, "conv1", SID, { tool_name: "Bash", arguments_preview: "ls", stillOpen: () => open }, () => {});
    const both = [card(false), card(true)];
    await Bun.sleep(30);
    expect(calls).toEqual([]);
    vault.up = true;
    expect(await Promise.all(both)).toEqual([null, { approved: true }]);
    expect(calls.map((c) => c.fn)).toEqual(["permissions:createPermissionRequest"]);
  });

  test("a line the daemon writes itself waits on disk, and one answer is told under one id", async () => {
    const vault = { up: false };
    start(vault);
    const { service, calls, sent } = server();
    const queue = queueIn("own-lines");
    const own = ownLines(service, queue);
    const cancelled: string[] = [];
    (service as any).cancelPendingMessage = async (id: string) => { cancelled.push(id); return true; };
    const late = new LateAnswerError("no-longer-waiting", { __cc_poll: true, keys: [], text: `use ${VALUE}` } as any);
    for (let offered = 0; offered < 2; offered++) await cancelUndeliverable(own, { _id: "m1", conversation_id: "conv1" }, late);
    await tellContextKept(own, "conv1", "no-line", () => {});
    await reportMemoryKill(own, "conv1", "Linux killed python3.", true);
    await own.addMessage({ conversationId: "conv1", messageUuid: "delivery-failed-m2", role: "system", content: `not sent: ${VALUE}`, timestamp: 1 });
    expect(calls).toEqual([]);
    expect(cancelled).toEqual(["m1", "m1"]); // the words are on disk by then
    queue.stop(); // killed at once: nothing is flushed on the way out

    const next = queueIn("own-lines"); // a restart
    void startRetriesOnceSettled(next, (op) => executeRetryOperation(op, { syncService: service, retryQueue: next, updateState: () => {} } as any));
    vault.up = true;
    await pollUntil(() => sent().length >= 4, "the lines arrive");
    next.stop();
    const ids = calls.filter((c) => c.fn === "messages:addMessages").flatMap((c) => c.args.messages.map((m: any) => m.message_uuid as string));
    expect(ids.sort()).toEqual(["answer-too-late-m1", "delivery-failed-m2", expect.stringMatching(/^memory-kill-/), expect.stringMatching(/^plan-context-kept-/)]);
    expect(JSON.stringify(calls)).not.toContain(VALUE);
  }, 60_000);

  test("a rule with a secret in it is never kept; every other card keeps its rules", async () => {
    start({ up: true });
    await whenVaultSettled();
    const { service, calls } = server();
    const card = (command: string) => service.createPermissionRequest({
      conversation_id: "conv1", session_id: SID, tool_name: "Bash", arguments_preview: command,
      rule_request: { permission: "bash", patterns: [command], always: [`${command} *`] },
      suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: `${command}:*` }] }],
    });
    await card(`echo ${VALUE}`);
    await card("git push");
    const [secret, plain] = calls.map((c) => c.args) as any[];
    expect(JSON.stringify(secret)).not.toContain(VALUE);
    expect(secret.rule_request).toEqual({ permission: "bash", patterns: ["echo [redacted:known:demo]"], always: [], opaque: true });
    expect(secret.suggestions).toBeUndefined();
    expect(plain.rule_request).toEqual({ permission: "bash", patterns: ["git push"], always: ["git push *"] });
    expect(plain.suggestions).toHaveLength(1);
  });

  test("text waits; status, deliveries and their confirmation do not", async () => {
    const vault = { up: false };
    start(vault);
    const { service, calls } = server();
    const held = [
      service.createConversation({ userId: "u", sessionId: SID, agentType: "claude_code", title: VALUE }),
      service.addMessage({ conversationId: "conv1", role: "assistant", content: VALUE, timestamp: 1 }),
      service.updateTitle("conv1", VALUE),
      service.updateAgentTitle("conv1", VALUE),
      service.linkSessions("conv1", "conv2", `about ${VALUE}`),
      service.syncPlanFromPlanMode({ sessionId: SID, planContent: `use ${VALUE}` }),
      service.createPermissionRequest({ conversation_id: "conv1", session_id: SID, tool_name: "Bash", arguments_preview: `echo ${VALUE}`,
        rule_request: { permission: "bash", patterns: [`echo ${VALUE}`], always: [`echo ${VALUE}`] }, suggestions: [`echo ${VALUE}`] }),
    ];
    await service.updateSessionAgentStatus("conv1", "working");
    await service.enqueueUserMessage("conv1", "hello");
    await service.updateMessageStatus({ messageId: "p1", status: "delivered", deliveredAt: 1 });
    await service.retryMessage("p1", { holdReason: "a dialog", holdScreen: VALUE });
    await service.linkSessions("conv1", "conv2");
    await service.createSessionNotification({ conversation_id: "conv1", type: "permission_request", title: "Permission needed", message: VALUE });
    await Bun.sleep(30);
    expect(calls.map((c) => c.fn).sort()).toEqual([
      "conversations:linkSessions", "managedSessions:updateAgentStatus", "notifications:createSessionNotification",
      "pendingMessages:retryMessage", "pendingMessages:sendMessageToSession", "pendingMessages:updateMessageStatus",
    ]);
    expect(JSON.stringify(calls)).not.toContain(VALUE);
    expect(redactFrame(`$ echo ${VALUE}`, 80)).not.toContain(VALUE);
    vault.up = true;
    await whenVaultSettled();
    await Promise.all(held);
    expect(calls.length).toBe(6 + held.length);
    expect(JSON.stringify(calls)).not.toContain(VALUE);
    expect(redactFrame(`$ echo ${VALUE}`, 80)).toContain("[redacted:known:demo]");
  }, 60_000);
});

test("the machine says after a minute that its sync waits, since when and why", () => {
  const since = Date.UTC(2026, 11, 26, 15, 12);
  expect(vaultWaitBlock(null)).toEqual([]);
  expect(vaultWaitBlock({ since, error: null }, since + 59_000)).toEqual([]);
  expect(vaultWaitBlock({ since, error: "the server did not answer in time" }, since + 60_000)[0]!.reason)
    .toBe("Syncing waits for the Vault list since Dec 26, 15:12 UTC. Last error: the server did not answer in time.");
});
