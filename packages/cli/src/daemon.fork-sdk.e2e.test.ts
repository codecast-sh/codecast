// FIRST import: it moves this process onto a private tmux server before daemon.js
// snapshots the environment.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ELSEWHERE_NOTICE, FALLBACK_NOTICE, KEPT_NOTICE, sayForkNotices } from "./claudeSdk/forkNotice.js";
import { executeRemoteCommandForTests as runCommand, hibernationConcurrencyForTests as h, resumeOrRepair, setClaudeSdkBackendForTests, setSyncServiceForTests, trackSessionPaneForTests } from "./daemon.js";
import type { Config } from "./config/types.js";
import { dropResumeInFlight } from "./resumeClaim.js";
import type { SyncService } from "./syncService.js";
import type { ClaudeSdkBackend } from "./claudeSdk/backend.js";
import type { SdkLaunchSpec } from "./claudeSdk/options.js";
import { cleanupShimScript, installNamedClaude, writeShimScript } from "./test-helpers/fakeClaudeShim.js";
import { waitFor } from "./test-helpers/messagingHarness.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { hasTmux, tmuxRun } from "./tmux.js";

// A fork of a Claude session that ran in an SDK host opens in a host, and one of a tmux session in
// tmux, through the daemon's own resume: the fork's one in-flight start, after the live pane was
// looked for and the transcript rebuilt. The host is a stand-in backend that records what it is
// asked; the tmux side is a real pane running the fake claude.

const KEEPALIVE = `cc-fork-sdk-keepalive-${process.pid}`;
const TIMEOUT = 60_000;
const PARENT = crypto.randomUUID();

describe.skipIf(!hasTmux())("a fork of a Claude session resumes on its parent's backend", () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fork-sdk-")));
  const bin = path.join(cwd, "bin");
  const argsFile = path.join(cwd, "args");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fork-sdk-home-")));
  const realHome = process.env.HOME;
  const realPath = process.env.PATH;
  const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const shim = writeShimScript({ sessionId: crypto.randomUUID() });
  const configFile = path.join(process.env.CODECAST_DIR!, "config.json");
  let exportServer: ReturnType<typeof Bun.serve> | undefined;
  const conversations = new Set<string>();
  const sessions = new Set<string>();

  const launches = (): string[] => (fs.existsSync(argsFile) ? fs.readFileSync(argsFile, "utf-8").trim().split("\n").filter(Boolean) : []);
  const writeTranscript = (id: string, text = "hello") =>
    fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), `${JSON.stringify({
      type: "user", uuid: crypto.randomUUID(), parentUuid: null, sessionId: id, cwd,
      timestamp: new Date().toISOString(), message: { role: "user", content: text },
    })}\n`);

  /** A backend that hosts what it is asked to start, as ClaudeSdkBackend does: it owns a conversation from the moment start is called. */
  function backend(o: { parents?: string[]; gate?: Promise<void>; fail?: boolean; failAfterHost?: boolean; stubborn?: boolean } = {}) {
    const bound = new Map<string, string>();
    let started: Promise<unknown> | undefined;
    const calls = { start: [] as SdkLaunchSpec[], accounts: [] as Array<string | undefined>, deliver: [] as Array<[string, string, string]>, stop: [] as Array<[string, unknown]> };
    const stub = strictStub<ClaudeSdkBackend>("backend", {
      owns: (c) => bound.has(c),
      conversationForSession: (s) => (o.parents?.includes(s) ? "parentConv" : [...bound].find(([, session]) => session === s)?.[0]),
      sessionFor: (c) => bound.get(c),
      specFor: () => undefined,
      start: (c, spec, account) => {
        calls.start.push(spec);
        calls.accounts.push(account);
        bound.set(c, spec.sessionId);
        started = (async () => {
          await o.gate;
          if (o.fail) { bound.delete(c); throw new Error("host did not start"); }
          // The host is up, and something after it throws (the daemon's binding step).
          if (o.failAfterHost) throw new Error("binding failed");
        })();
        return started.then(() => undefined as never);
      },
      ensure: async (c) => { await started?.catch(() => {}); return bound.has(c) ? ({} as never) : null; },
      deliver: async (c, id, text) => { calls.deliver.push([c, id, text]); return "sent"; },
      stop: async (c, opts) => { calls.stop.push([c, opts]); if (o.stubborn) throw new Error("will not stop"); bound.delete(c); return true; },
    });
    setClaudeSdkBackendForTests(stub);
    return { calls, bound, stopHost: async (c: string) => { bound.delete(c); } };
  }

  /** A sync service that holds the first read of the conversation's row of the chosen kind until released. strict: the read that builds the resume command, before the session id changes; else the effort read, right before the host starts. */
  function syncHold(kind: "strict" | "effort") {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let held = false;
    const impl = {
      getProjectInfo: async (_c: string, opts?: { strict?: boolean }) => {
        if (!!opts?.strict === (kind === "strict") && !held) { held = true; reached.resolve(); await release.promise; }
        return null; // no row to read: a session with memory
      },
    };
    // Every other call a resume makes of the service answers nothing.
    setSyncServiceForTests(new Proxy(impl, { get: (t, k) => (k in t ? (t as never)[k] : typeof k === "symbol" || k === "then" ? undefined : async () => undefined) }) as unknown as SyncService);
    return { reached: reached.promise, release: release.resolve };
  }

  let commands = 0;
  /** The command the server sends for a fork: the batch of commands records it before any command runs (no sign-in here, so no command runs). */
  const forkCommand = (conversationId: string, sessionId: string, over: Record<string, unknown> = {}) =>
    h.executeCommandBatch([{ id: `fork-cmd-${process.pid}-${++commands}`, command: "fork_session", args: JSON.stringify({ conversation_id: conversationId, session_id: sessionId, agent_type: "claude_code", fork: true, parent_session_id: PARENT, ...over }) }], {} as Config, "TEST");

  /** The resume a fork command (or a redelivered one) runs, and the one a message for the fork starts: neither carries a fork option, the conversation's record steers both. */
  const resume = (sessionId: string, conversationId: string, content: string, extra: Record<string, unknown> = {}) => {
    conversations.add(conversationId);
    sessions.add(sessionId);
    return h.autoResumeSession(sessionId, content, {}, cwd, conversationId, "claude", { userInitiated: true, ...extra } as never);
  };

  beforeAll(() => {
    process.env.HOME = home;
    process.env.PATH = `${bin}:${realPath}`;
    installNamedClaude(bin, argsFile, shim);
    // The SDK check reads the version; a launch is whatever else the daemon runs.
    const wrapper = fs.readFileSync(path.join(bin, "claude"), "utf-8");
    fs.writeFileSync(path.join(bin, "claude"), wrapper.replace("#!/bin/bash\n", '#!/bin/bash\n[ "$1" = "--version" ] && { echo "2.1.319 (Claude Code)"; exit 0; }\n'), { mode: 0o755 });
    fs.mkdirSync(projectDir, { recursive: true });
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    tmuxRun(["set-option", "-g", "default-command", `PATH='${bin}':"$PATH" HOME='${home}' exec bash --norc --noprofile`]);
    // The export a fork from an earlier message is rebuilt from.
    exportServer = Bun.serve({
      port: 0,
      fetch: () => Response.json({
        conversation: { id: "rebuilt", title: "t", session_id: "x", agent_type: "claude", project_path: cwd, model: null, message_count: 2, started_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        messages: [
          { role: "user", content: "an earlier question", timestamp: new Date(Date.now() - 2000).toISOString(), message_uuid: crypto.randomUUID() },
          { role: "assistant", content: "an earlier answer", timestamp: new Date(Date.now() - 1000).toISOString(), message_uuid: crypto.randomUUID() },
        ],
        done: true,
      }),
    });
  });

  beforeEach(() => {
    fs.rmSync(argsFile, { force: true });
    fs.rmSync(configFile, { force: true });
  });

  afterEach(() => {
    setClaudeSdkBackendForTests(null);
    setSyncServiceForTests(null);
    const panes = tmuxRun(["list-sessions", "-F", "#{session_name} #{@codecast_conversation_id}"]).stdout?.toString() ?? "";
    for (const line of panes.split("\n")) {
      const [name, conv] = line.split(" ");
      if (name && conv && conversations.has(conv)) tmuxRun(["kill-session", "-t", name]);
    }
    for (const id of sessions) trackSessionPaneForTests(id, null);
    sessions.clear();
    conversations.clear();
    for (const key of [...h.resumeInFlight.keys()]) h.resumeInFlight.delete(key);
    fs.rmSync(configFile, { force: true });
  });

  afterAll(() => {
    exportServer?.stop(true);
    tmuxRun(["set-option", "-gu", "default-command"]);
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    cleanupShimScript(shim);
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    process.env.PATH = realPath;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const deliver = resume;

  /** A fork from an earlier message: no transcript yet, so the resume rebuilds it from the export under a new session id. */
  const earlierFork = () => {
    fs.writeFileSync(configFile, JSON.stringify({ user_id: "u1", auth_token: "token", convex_url: `http://127.0.0.1:${exportServer!.port}` }));
    return `forked-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  };
  /** A fork the server named forked-cli-...: its transcript is on disk under that name and runs under a UUID copy. */
  const cliFork = (mode = "plan") => {
    const id = `forked-cli-${crypto.randomUUID()}`;
    fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), `${JSON.stringify({
      type: "user", uuid: crypto.randomUUID(), parentUuid: null, sessionId: id, cwd, permissionMode: mode,
      timestamp: new Date().toISOString(), message: { role: "user", content: "hello" },
    })}\n`);
    return id;
  };
  const uuidIn = (specs: SdkLaunchSpec[]) => specs[0]!.sessionId;

  test("a seed message that arrives while the fork starts leads to one host, and the text reaches it once", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const gate = Promise.withResolvers<void>();
    const b = backend({ parents: [PARENT], gate: gate.promise });
    await forkCommand("conv-seed", id);
    const starter = resume(id, "conv-seed", "");
    const seed = deliver(id, "conv-seed", "the seed message");
    await pollUntil(() => b.calls.start.length > 0, "the host start");
    gate.resolve();
    expect(await Promise.all([starter, seed])).toEqual([true, true]);
    expect(b.calls.start).toHaveLength(1);
    expect(b.calls.start[0]).toMatchObject({ conversationId: "conv-seed", sessionId: id });
    expect(b.calls.deliver.map(([, , text]) => text)).toEqual(["the seed message"]);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("a message under the session id the resume changed to, arriving while the host starts, leads to one host and no pane", async () => {
    const others = new Set(fs.readdirSync(projectDir));
    const forked = cliFork();
    const gate = Promise.withResolvers<void>();
    const hold = syncHold("effort");
    const b = backend({ parents: [PARENT], gate: gate.promise });
    await forkCommand("conv-newid", forked);
    const starter = resume(forked, "conv-newid", "");
    // The resume has copied the transcript under a UUID and is about to start the host: owns() is still false.
    await hold.reached;
    expect(b.calls.start).toHaveLength(0);
    const copy = fs.readdirSync(projectDir).find((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f) && !others.has(f))!.replace(".jsonl", "");
    sessions.add(copy);
    const seed = deliver(copy, "conv-newid", "the seed under the new id");
    hold.release();
    await pollUntil(() => b.calls.start.length > 0, "the host start");
    gate.resolve();
    expect(await Promise.all([starter, seed])).toEqual([true, true]);
    expect(b.calls.start).toHaveLength(1);
    expect(b.calls.start[0]!.sessionId).toBe(copy);
    expect(launches()).toHaveLength(0);
    expect(b.calls.deliver.map(([, , text]) => text)).toEqual(["the seed under the new id"]);
  }, TIMEOUT);

  test("a fork keeps the permission mode of its transcript through the session id change", async () => {
    for (const mode of ["plan", "acceptEdits"]) {
      const forked = cliFork(mode);
      const b = backend({ parents: [PARENT] });
      await forkCommand(`conv-mode-${mode}`, forked);
      expect(await resume(forked, `conv-mode-${mode}`, "")).toBe(true);
      expect(b.calls.start).toHaveLength(1);
      sessions.add(uuidIn(b.calls.start));
      expect(b.calls.start[0]!.sessionId).not.toBe(forked);
      expect(b.calls.start[0]!.args.join(" ")).toContain(`--permission-mode ${mode}`);
    }
  }, TIMEOUT);

  test("a delivery whose resume starts before the fork command still opens the fork on the SDK", async () => {
    const forked = cliFork();
    const hold = syncHold("strict");
    const b = backend({ parents: [PARENT] });
    const delivery = deliver(forked, "conv-late-cmd", "the message that came first");
    await hold.reached;
    await forkCommand("conv-late-cmd", forked);
    hold.release();
    expect(await delivery).toBe(true);
    expect(b.calls.start).toHaveLength(1);
    sessions.add(uuidIn(b.calls.start));
    expect(b.calls.deliver.map(([, , text]) => text)).toEqual(["the message that came first"]);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("a command that is not a plain Claude fork steers no resume to the SDK", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-restart", id, { fork: undefined });
    await forkCommand("conv-switch", id, { switch_agent: true });
    await forkCommand("conv-codex", id, { agent_type: "codex" });
    for (const conv of ["conv-restart", "conv-switch", "conv-codex"]) {
      await resume(id, conv, "");
      await waitFor(() => launches().length > 0, { timeoutMs: 15_000, label: "the tmux launch" });
      fs.rmSync(argsFile, { force: true });
      tmuxRun(["kill-session", "-t", `cc-resume-${id.slice(0, 8)}`]);
    }
    expect(b.calls.start).toHaveLength(0);
  }, TIMEOUT);

  test("the starter's own message reaches the host once, and a redelivered command starts nothing more", async () => {
    const forked = earlierFork();
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-own", forked);
    expect(await resume(forked, "conv-own", "the first message", { delivery: { messageId: "m-1" } })).toBe(true);
    expect(await resume(forked, "conv-own", "the first message", { delivery: { messageId: "m-1" } })).toBe(true);
    expect(b.calls.start).toHaveLength(1);
    sessions.add(b.calls.start[0]!.sessionId);
    // The host drops a repeated message id; both sends carry the same one.
    expect(b.calls.deliver.map(([, messageId, text]) => [messageId, text])).toEqual([["m-1", "the first message"], ["m-1", "the first message"]]);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("a fork with a live pane never gets a host", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    // An SDK start that gave up left the fork in tmux; the deferred resume then comes in.
    backend();
    expect(await resume(id, "conv-live", "")).toBe(true);
    expect(launches()).toHaveLength(1);
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-live", id);
    expect(await resume(id, "conv-live", "")).toBe(true);
    expect(b.calls.start).toHaveLength(0);
    expect(launches()).toHaveLength(1);
  }, TIMEOUT);

  test("a pane that comes up while the host is about to start is used, with no host and no second pane", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const hold = syncHold("effort");
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-late-pane", id);
    const resumed = resume(id, "conv-late-pane", "");
    await hold.reached;
    // Another launch of the fork, under a name this resume would not choose.
    const pane = `cc-claude-latepane-${process.pid}`;
    expect(tmuxRun(["new-session", "-d", "-s", pane, "-c", cwd]).status).toBe(0);
    tmuxRun(["send-keys", "-t", pane, `claude --resume ${id}`, "Enter"]);
    await waitFor(() => launches().length === 1, { timeoutMs: 15_000, label: "the other pane's claude" });
    trackSessionPaneForTests(id, pane);
    try {
      hold.release();
      expect(await resumed).toBe(true);
      expect(b.calls.start).toHaveLength(0);
      expect(launches()).toHaveLength(1);
      expect(tmuxRun(["list-sessions", "-F", "#{session_name}"]).stdout!.toString().split("\n").filter((n) => n && n !== KEEPALIVE)).toEqual([pane]);
    } finally {
      tmuxRun(["kill-session", "-t", pane]);
    }
  }, TIMEOUT);

  test("a fork from an earlier message, rebuilt under a new session id, opens on the SDK when its parent did", async () => {
    const forked = earlierFork();
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-rebuilt", forked);
    expect(await resume(forked, "conv-rebuilt", "")).toBe(true);
    expect(b.calls.start).toHaveLength(1);
    const spec = b.calls.start[0]!;
    // The host runs the transcript the rebuild wrote, under the new id the conversation now carries.
    expect(spec.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(spec.sessionId).not.toBe(forked);
    expect(spec.resume).toBe(true);
    expect(fs.existsSync(path.join(projectDir, `${spec.sessionId}.jsonl`))).toBe(true);
    expect(spec.args.join(" ")).toContain(spec.sessionId);
    expect(b.bound.get("conv-rebuilt")).toBe(spec.sessionId);
    expect(launches()).toHaveLength(0);
    sessions.add(spec.sessionId);
  }, TIMEOUT);

  test("a fork from an earlier message, rebuilt, opens in tmux when its parent ran there", async () => {
    const forked = earlierFork();
    writeTranscript(PARENT, "the parent");
    const b = backend();
    await forkCommand("conv-rebuilt-tmux", forked);
    expect(await resume(forked, "conv-rebuilt-tmux", "")).toBe(true);
    expect(b.calls.start).toHaveLength(0);
    await waitFor(() => launches().length === 1, { timeoutMs: 15_000, label: "the tmux launch" });
    sessions.add(launches()[0]!.match(/--resume ([0-9a-f-]{36})/)?.[1] ?? "");
    fs.rmSync(path.join(projectDir, `${PARENT}.jsonl`), { force: true });
  }, TIMEOUT);

  test("a fork killed while its host starts leaves no host and no pane", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const gate = Promise.withResolvers<void>();
    const b = backend({ parents: [PARENT], gate: gate.promise });
    await forkCommand("conv-killed", id);
    const started = resume(id, "conv-killed", "");
    await pollUntil(() => b.calls.start.length > 0, "the host start");
    // The kill ends the resume: another one takes its place, as a restart does.
    h.resumeInFlight.set(id, Promise.resolve(true));
    gate.resolve();
    expect(await started).toBe(false);
    expect(b.calls.stop).toEqual([["conv-killed", { forget: true }]]);
    expect(b.bound.size).toBe(0);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("a host start that fails after the fork was killed opens no pane", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const gate = Promise.withResolvers<void>();
    const b = backend({ parents: [PARENT], gate: gate.promise, fail: true });
    await forkCommand("conv-killed-failing", id);
    const started = resume(id, "conv-killed-failing", "");
    await pollUntil(() => b.calls.start.length > 0, "the host start");
    h.resumeInFlight.set(id, Promise.resolve(true));
    gate.resolve();
    expect(await started).toBe(false);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("a fork killed before its host is started never starts one", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-killed-early", id);
    const started = resume(id, "conv-killed-early", "");
    h.resumeInFlight.set(id, Promise.resolve(true));
    expect(await started).toBe(false);
    expect(b.calls.start).toHaveLength(0);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("a host that does not come up leaves the fork to tmux, once", async () => {
    const forked = earlierFork();
    const b = backend({ parents: [PARENT], fail: true });
    await forkCommand("conv-failed", forked);
    expect(await resume(forked, "conv-failed", "")).toBe(true);
    expect(b.calls.start).toHaveLength(1);
    await waitFor(() => launches().length === 1, { timeoutMs: 15_000, label: "the tmux launch" });
    expect(launches()).toHaveLength(1);
    expect(b.bound.size).toBe(0);
  }, TIMEOUT);

  test("a throw after the host came up stops the host before the pane opens, so one process runs", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT], failAfterHost: true });
    await forkCommand("conv-throw", id);
    expect(await resume(id, "conv-throw", "")).toBe(true);
    expect(b.calls.stop).toEqual([["conv-throw", { forget: true }]]);
    expect(b.bound.size).toBe(0);
    await waitFor(() => launches().length === 1, { timeoutMs: 15_000, label: "the tmux launch" });
  }, TIMEOUT);

  test("a host that will not stop after a failed start is left alone, with no pane beside it", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT], failAfterHost: true, stubborn: true });
    await forkCommand("conv-stubborn", id);
    expect(await resume(id, "conv-stubborn", "")).toBe(false);
    expect(b.bound.size).toBe(1);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("the account gate is free while the host starts", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const gate = Promise.withResolvers<void>();
    const b = backend({ parents: [PARENT], gate: gate.promise });
    await forkCommand("conv-gate", id);
    const started = resume(id, "conv-gate", "");
    await pollUntil(() => b.calls.start.length > 0, "the host start");
    // An account switch waits for every launch that holds the gate: it must not wait on this one.
    let switched = false;
    const switching = h.accountLifecycleGate.acquireSwitch().then((release) => { switched = true; release(); });
    await pollUntil(() => switched, "the account switch to get the gate");
    await switching;
    gate.resolve();
    expect(await started).toBe(true);
  }, TIMEOUT);

  test("a fork that settled on the SDK and was then moved to the terminal resumes in tmux", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-moved", id);
    expect(await resume(id, "conv-moved", "")).toBe(true);
    expect(b.calls.start).toHaveLength(1);
    // The server's copy completes, and its resume_session names the parent once more.
    await forkCommand("conv-moved", id, { parent_session_id: undefined, fork_of_session_id: PARENT });
    expect(await resume(id, "conv-moved", "")).toBe(true);
    // The person switches the conversation to the terminal: the host is gone and forgotten.
    await b.stopHost("conv-moved");
    expect(await resume(id, "conv-moved", "")).toBe(true);
    expect(b.calls.start).toHaveLength(1);
    await waitFor(() => launches().length === 1, { timeoutMs: 15_000, label: "the tmux launch" });
  }, TIMEOUT);

  /** A sync service that answers the pin and records what is written on the session. */
  function account(pin: { cc_account: string | null; cc_account_auto?: boolean } | null, row?: { cc_account: string | null }) {
    const written: Array<[string, string | undefined, unknown]> = [];
    const impl = {
      pinForResume: async () => pin,
      getProjectInfo: async () => (row ? { ...row, effort: null } : null),
      // The notice is a line in the conversation; an error on the session (setSessionError) would mark a healthy fork failed.
      addMessages: async (p: { conversationId: string; messages: Array<{ messageUuid: string; role: string; subtype: string; content: string }> }) => {
        for (const m of p.messages) { expect([m.role, m.subtype, m.messageUuid]).toEqual(["system", "informational", `codecast-notice:fork:${p.conversationId}`]); written.push([p.conversationId, m.content, undefined]); }
        return { inserted: 1, ids: [] };
      },
      setSessionError: async () => { throw new Error("a notice is no session error"); },
    };
    setSyncServiceForTests(new Proxy(impl, { get: (t, k) => (k in t ? (t as never)[k] : typeof k === "symbol" || k === "then" ? undefined : async () => undefined) }) as unknown as SyncService);
    return written;
  }

  test("a fork whose pinned account this machine cannot launch says so on the session, once", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT] });
    const written = account({ cc_account: "work" });
    await forkCommand("conv-acct-gone", id, { fork_account: "kept" });
    expect(await resume(id, "conv-acct-gone", "")).toBe(true);
    expect(b.calls.start).toHaveLength(1);
    // Carried to the host as the pin the row holds.
    expect(b.calls.accounts).toEqual(["work"]);
    expect(written).toHaveLength(1);
    expect(written[0]![0]).toBe("conv-acct-gone");
    expect(written[0]![1]).toBe(KEPT_NOTICE);
    expect(written[0]![1]).not.toContain("work");
    // The server's own resume when the copy completes says nothing more.
    await forkCommand("conv-acct-gone", id, { fork_account: "kept" });
    expect(await resume(id, "conv-acct-gone", "")).toBe(true);
    expect(written).toHaveLength(1);
  }, TIMEOUT);

  test("a fork whose account could not travel says so, in tmux as well", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    writeTranscript(PARENT, "the parent");
    backend();
    const written = account({ cc_account: null });
    await forkCommand("conv-acct-elsewhere", id, { fork_account: "elsewhere" });
    expect(await resume(id, "conv-acct-elsewhere", "")).toBe(true);
    await waitFor(() => launches().length === 1, { timeoutMs: 15_000, label: "the tmux launch" });
    expect(written.map(([c]) => c)).toEqual(["conv-acct-elsewhere"]);
    expect(written[0]![1]).toBe(ELSEWHERE_NOTICE);
    fs.rmSync(path.join(projectDir, `${PARENT}.jsonl`), { force: true });
  }, TIMEOUT);

  test("a fork with no word about an account, or of a pin the machine chose, says nothing", async () => {
    for (const [conv, over, pin] of [["conv-acct-none", {}, { cc_account: "work" }], ["conv-acct-auto", { fork_account: "kept" }, { cc_account: "work", cc_account_auto: true }]] as const) {
      const id = crypto.randomUUID();
      writeTranscript(id);
      backend({ parents: [PARENT] });
      const written = account(pin);
      await forkCommand(conv, id, over);
      expect(await resume(id, conv, "")).toBe(true);
      expect(written).toEqual([]);
    }
  }, TIMEOUT);

  test("a host that does not come up says why on the session, as a manual switch does", async () => {
    const forked = earlierFork();
    backend({ parents: [PARENT], fail: true });
    const written = account({ cc_account: null });
    await forkCommand("conv-why", forked);
    expect(await resume(forked, "conv-why", "")).toBe(true);
    await waitFor(() => launches().length === 1, { timeoutMs: 15_000, label: "the tmux launch" });
    expect(written).toHaveLength(1);
    expect(written[0]![1]).toBe(FALLBACK_NOTICE);
  }, TIMEOUT);

  test("the host is started on the account the row names when the pin lookup fails", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT] });
    account(null, { cc_account: "work" });
    await forkCommand("conv-row-pin", id);
    expect(await resume(id, "conv-row-pin", "")).toBe(true);
    expect(b.calls.accounts).toEqual(["work"]);
  }, TIMEOUT);

  /** The fork command as resume_session runs it: the resume, and the repair when that did not resume. */
  const command = (sessionId: string, conversationId: string, first: () => Promise<boolean>) =>
    resumeOrRepair(sessionId, first, () => h.repairAndResumeSession(sessionId, "", {}, cwd, conversationId, undefined, { userInitiated: true } as never));

  test("the repair step does not bring back a fork that was killed while its host started", async () => {
    const forked = earlierFork();
    const gate = Promise.withResolvers<void>();
    const b = backend({ parents: [PARENT], gate: gate.promise });
    await forkCommand("conv-repair", forked);
    const outcome = command(forked, "conv-repair", () => resume(forked, "conv-repair", ""));
    await pollUntil(() => b.calls.start.length > 0, "the host start");
    // The kill: it clears the resume's tracking and stops what runs.
    dropResumeInFlight(forked);
    gate.resolve();
    expect(await outcome).toBe("cancelled");
    expect(b.calls.start).toHaveLength(1);
    expect(b.bound.size).toBe(0);
    expect(launches()).toHaveLength(0);
  }, TIMEOUT);

  test("the repair step does not bring back a tmux fork that was killed before its pane opened", async () => {
    const forked = earlierFork();
    writeTranscript(PARENT, "the parent");
    const b = backend();
    await forkCommand("conv-repair-tmux", forked);
    const outcome = command(forked, "conv-repair-tmux", () => resume(forked, "conv-repair-tmux", ""));
    // The kill clears the resume's tracking: it ends without a pane.
    dropResumeInFlight(forked);
    expect(await outcome).toBe("cancelled");
    expect(b.calls.start).toHaveLength(0);
    expect(launches()).toHaveLength(0);
    fs.rmSync(path.join(projectDir, `${PARENT}.jsonl`), { force: true });
  }, TIMEOUT);

  test("a restart after the kill resumes the fork again", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT] });
    await forkCommand("conv-restart-after-kill", id);
    const killed = command(id, "conv-restart-after-kill", () => resume(id, "conv-restart-after-kill", ""));
    dropResumeInFlight(id);
    expect(await killed).toBe("cancelled");
    expect(await command(id, "conv-restart-after-kill", () => resume(id, "conv-restart-after-kill", ""))).toBe("resumed");
    expect(b.calls.start).toHaveLength(1);
  }, TIMEOUT);

  test("a host that stayed up after its start threw leaves no word that the fork runs in the terminal", async () => {
    const id = crypto.randomUUID();
    writeTranscript(id);
    const b = backend({ parents: [PARENT], failAfterHost: true, stubborn: true });
    const written = account({ cc_account: null });
    await forkCommand("conv-stale-note", id);
    expect(await resume(id, "conv-stale-note", "")).toBe(false);
    expect(b.bound.size).toBe(1);
    // The fork does not run in the terminal, so a notice step reached now has nothing to say about one.
    const said: string[] = [];
    await sayForkNotices(true, "conv-stale-note", { server: { addMessages: async (p: { messages: Array<{ content: string }> }) => { said.push(...p.messages.map((m) => m.content)); return { inserted: 1, ids: [] }; } } as never, log: () => {} });
    expect(said).toEqual([]);
    // A later resume finds the host and uses it.
    expect(await resume(id, "conv-stale-note", "")).toBe(true);
    expect(launches()).toHaveLength(0);
    expect(written).toEqual([]);
  }, TIMEOUT);

  /** The kill the server sends, through the daemon's own command: kill_session, with the session id the conversation holds when it is sent. */
  const kill = (conversationId: string, sessionId: string | undefined) =>
    runCommand(`kill-${process.pid}-${++commands}`, "kill_session", { site_url: `http://127.0.0.1:${exportServer!.port}`, auth_token: "t" } as Config, JSON.stringify({ conversation_id: conversationId, ...(sessionId ? { session_id: sessionId } : {}) }));

  test("a kill_session that comes after the resume changed the fork's session id ends the fork, and no pane opens", async () => {
    const forked = earlierFork();
    const gate = Promise.withResolvers<void>();
    const b = backend({ parents: [PARENT], gate: gate.promise });
    await forkCommand("conv-kill-real", forked);
    // The conversation cache holds the fork under the id the server created it with (the daemon writes it when it binds the conversation).
    const cacheFile = path.join(process.env.CODECAST_DIR!, "conversations.json");
    fs.writeFileSync(cacheFile, JSON.stringify({ [forked]: "conv-kill-real" }));
    const outcome = command(forked, "conv-kill-real", () => resume(forked, "conv-kill-real", ""));
    await pollUntil(() => b.calls.start.length > 0, "the host start");
    // The rebuild changed the id: the host runs under the new one, the resume is tracked under the old.
    const changed = uuidIn(b.calls.start);
    expect(changed).not.toBe(forked);
    sessions.add(changed);
    await kill("conv-kill-real", changed);
    gate.resolve();
    expect(await outcome).toBe("cancelled");
    expect(b.bound.size).toBe(0);
    expect(launches()).toHaveLength(0);
    fs.rmSync(cacheFile, { force: true });
  }, TIMEOUT);
});
