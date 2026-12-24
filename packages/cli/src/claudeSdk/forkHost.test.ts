// A fork opens on its parent's backend: the decision with stub deps, then a
// fork against real SDK hosts running the replaying fake claude. The daemon's
// own wiring (one start inside the fork's resume) is tested by
// daemon.fork-sdk.e2e.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "./backend.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { forkBackend, forkResumeOption, resumeClaudeInSdk, sendToSdkHost, startForkInSdk, type SdkForkDeps, type SdkStartArgs } from "./forkHost.js";
import { fakeWorld, until, type FakeWorld } from "./testing/harness.js";

const PARENT = "11111111-1111-4111-8111-111111111111";
const FORK = "22222222-2222-4222-8222-222222222222";

let savedBackendEnv: string | undefined;
beforeEach(() => { savedBackendEnv = process.env.CODECAST_CLAUDE_BACKEND; delete process.env.CODECAST_CLAUDE_BACKEND; });
afterEach(() => { if (savedBackendEnv === undefined) delete process.env.CODECAST_CLAUDE_BACKEND; else process.env.CODECAST_CLAUDE_BACKEND = savedBackendEnv; });

/** A transcript Claude wrote, with the permission mode the session last ran in. */
function transcript(dir: string, mode: string): string {
  const folder = path.join(dir, "projects", claudeProjectDirName(dir));
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${FORK}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", cwd: dir, permissionMode: mode, message: { role: "user", content: "hi" } })}\n`);
  return file;
}

type Over = Partial<SdkForkDeps> & { sdkParents?: string[]; localSessions?: string[]; owned?: string[] };

function stub(over: Over = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "forkhost-"));
  const started: SdkStartArgs[] = [];
  const delivered: Array<[string, string, string]> = [];
  const stopped: Array<[string, unknown]> = [];
  const events: string[] = [];
  const owned = new Set(over.owned ?? []);
  const { sdkParents, localSessions, owned: _owned, ...rest } = over;
  const deps: SdkForkDeps = {
    config: {},
    profile: async () => null,
    profileModel: () => [],
    pin: async () => ({ cc_account: "work", cc_account_auto: true }),
    sanitize: (a) => a,
    start: async (o) => { events.push("start"); started.push(o); owned.add(o.conversationId); },
    backend: {
      owns: (c) => owned.has(c),
      conversationForSession: (s) => (sdkParents?.includes(s) ? "parentConv" : undefined),
      sessionFor: (c) => (owned.has(c) ? FORK : undefined),
      deliver: async (c, id, text) => { delivered.push([c, id, text]); return "sent"; },
      stop: async (c, opts) => { stopped.push([c, opts]); owned.delete(c); return true; },
    },
    findSession: (s) => (localSessions?.includes(s) ? { path: `/x/${s}.jsonl` } : null),
    binary: () => "/usr/bin/claude",
    refusal: async () => null,
    effort: async () => "high",
    holdAccount: async () => { events.push("hold"); return () => { events.push("release"); }; },
    log: () => {},
    ...rest,
  };
  return { deps, started, delivered, stopped, events, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** The fork the resume has settled: its folder, its transcript, what it was asked to say. */
const fork = (s: { dir: string }, over: Partial<Parameters<typeof startForkInSdk>[1]> = {}) => ({
  conversationId: "forkConv", sessionId: FORK, cwd: s.dir, transcriptPath: transcript(s.dir, "plan"), content: "", ...over,
});

describe("forkBackend", () => {
  const backend = { conversationForSession: (s: string) => (s === PARENT ? "parentConv" : undefined) };
  const elsewhere = () => false;

  test("an SDK parent gives an SDK fork, whatever the machine default", () => {
    expect(forkBackend({ parentSessionId: PARENT, backend, parentOnThisMachine: () => true, machineDefault: "tmux" })).toBe("sdk");
  });

  test("a tmux parent on this machine gives a tmux fork, whatever the machine default", () => {
    expect(forkBackend({ parentSessionId: "other", backend, parentOnThisMachine: () => true, machineDefault: "sdk" })).toBe("tmux");
  });

  test("a parent on another machine, or none named, takes the machine default", () => {
    expect(forkBackend({ parentSessionId: "other", backend, parentOnThisMachine: elsewhere, machineDefault: "sdk" })).toBe("sdk");
    expect(forkBackend({ parentSessionId: "other", backend, parentOnThisMachine: elsewhere, machineDefault: "tmux" })).toBe("tmux");
    expect(forkBackend({ parentSessionId: undefined, backend, parentOnThisMachine: () => true, machineDefault: "sdk" })).toBe("sdk");
    expect(forkBackend({ parentSessionId: undefined, backend, parentOnThisMachine: () => true, machineDefault: "tmux" })).toBe("tmux");
  });
});

describe("forkResumeOption", () => {
  test("a plain Claude fork carries its parent, under either name the server sends it, and a fork that names none carries none", () => {
    expect(forkResumeOption({ fork: true, parent_session_id: PARENT }, "claude")).toEqual({ sdkFork: { parentSessionId: PARENT } });
    expect(forkResumeOption({ fork: true, fork_of_session_id: PARENT }, "claude")).toEqual({ sdkFork: { parentSessionId: PARENT } });
    expect(forkResumeOption({ fork: true, parent_session_id: "", fork_of_session_id: PARENT }, "claude")).toEqual({ sdkFork: { parentSessionId: PARENT } });
    expect(forkResumeOption({ fork: true }, "claude")).toEqual({ sdkFork: { parentSessionId: undefined } });
  });

  test("a restart, an agent switch and a fork into another agent keep their usual resume", () => {
    expect(forkResumeOption({ parent_session_id: PARENT }, "claude")).toEqual({});
    expect(forkResumeOption({ fork: true, switch_agent: true, parent_session_id: PARENT }, "claude")).toEqual({});
    for (const agent of ["codex", "opencode", "grok", "cursor"]) {
      expect(forkResumeOption({ fork: true, parent_session_id: PARENT }, agent)).toEqual({});
      expect(forkResumeOption({ fork: true, fork_of_session_id: PARENT }, agent)).toEqual({});
    }
  });
});

describe("startForkInSdk", () => {
  test("a fork of an SDK parent starts an SDK host for the fork's own session, in the folder and transcript the resume settled", async () => {
    const s = stub({ sdkParents: [PARENT] });
    const f = fork(s);
    expect(await startForkInSdk(s.deps, { ...f, parentSessionId: PARENT })).toBe("started");
    expect(s.started).toHaveLength(1);
    expect(s.started[0]).toMatchObject({ conversationId: "forkConv", sessionId: FORK, cwd: s.dir, binary: "/usr/bin/claude", transcriptPath: f.transcriptPath });
    s.cleanup();
  });

  test("model, effort, permission mode, account and profile ride the start as a tmux resume carries them", async () => {
    const profile = { id: "p1", model: "opus" } as never;
    const s = stub({ sdkParents: [PARENT], profile: async () => profile, profileModel: (_f, m) => ["--model", m ?? ""] });
    await startForkInSdk(s.deps, { ...fork(s), parentSessionId: PARENT });
    const o = s.started[0];
    // The mode is the transcript's own (plan), not the machine default (bypass).
    expect(o.binaryArgs.join(" ")).toContain("--permission-mode plan");
    expect(o.binaryArgs.join(" ")).toContain("--effort high");
    expect(o.binaryArgs.join(" ")).toContain("--model opus");
    expect(o.binaryArgs.join(" ")).toContain(`--session-id ${FORK}`);
    expect(o).toMatchObject({ account: "work", accountPinBy: "machine", claudeProfile: profile });
    s.cleanup();
  });

  test("a fork of a tmux parent stays in tmux, and so does one whose host would be refused", async () => {
    const tmux = stub({ localSessions: [PARENT] });
    expect(await startForkInSdk(tmux.deps, { ...fork(tmux), parentSessionId: PARENT })).toBe("tmux");
    expect(tmux.started).toHaveLength(0);
    const refused = stub({ sdkParents: [PARENT], refusal: async () => "Claude Code 2.0.0 is older than 2.1.248" });
    expect(await startForkInSdk(refused.deps, { ...fork(refused), parentSessionId: PARENT })).toBe("tmux");
    expect(refused.started).toHaveLength(0);
    expect(refused.events).toEqual([]);
    tmux.cleanup(); refused.cleanup();
  });

  test("a fork that names no parent, or whose parent is elsewhere, follows the machine default", async () => {
    const dflt = (claude_backend: "sdk" | "tmux", over: Over = {}) => stub({ config: { claude_backend }, ...over });
    const none = dflt("tmux");
    expect(await startForkInSdk(none.deps, fork(none))).toBe("tmux");
    const sdk = dflt("sdk");
    expect(await startForkInSdk(sdk.deps, fork(sdk))).toBe("started");
    const away = dflt("sdk");
    expect(await startForkInSdk(away.deps, { ...fork(away), parentSessionId: PARENT })).toBe("started");
    for (const x of [none, sdk, away]) x.cleanup();
  });

  test("a host that does not come up leaves the fork to tmux, and the account hold is let go", async () => {
    const down = stub({ sdkParents: [PARENT], start: async () => { throw new Error("host did not start"); } });
    expect(await startForkInSdk(down.deps, { ...fork(down), parentSessionId: PARENT })).toBe("tmux");
    expect(down.events).toEqual(["hold", "release"]);
    expect(down.delivered).toHaveLength(0);
    down.cleanup();
  });

  test("a host already running the fork is not started again, and the resume's message goes to it", async () => {
    const s = stub({ sdkParents: [PARENT], owned: ["forkConv"] });
    expect(await startForkInSdk(s.deps, { ...fork(s, { content: "hello", messageId: "m-1" }), parentSessionId: PARENT })).toBe("owned");
    expect(s.started).toHaveLength(0);
    expect(s.delivered).toEqual([["forkConv", "m-1", "hello"]]);
    s.cleanup();
  });

  test("the message the resume carries reaches the new host once, under its message id", async () => {
    const s = stub({ sdkParents: [PARENT] });
    expect(await startForkInSdk(s.deps, { ...fork(s, { content: "the seed", messageId: "m-7" }), parentSessionId: PARENT })).toBe("started");
    expect(s.delivered).toEqual([["forkConv", "m-7", "the seed"]]);
    const quiet = stub({ sdkParents: [PARENT] });
    await startForkInSdk(quiet.deps, { ...fork(quiet), parentSessionId: PARENT });
    expect(quiet.delivered).toHaveLength(0);
    s.cleanup(); quiet.cleanup();
  });

  test("a resume that may no longer go on starts no host, and a host it started is stopped and forgotten", async () => {
    const early = stub({ sdkParents: [PARENT], duringTransfer: async <T,>(_run: () => Promise<T>) => "closed" as const });
    expect(await startForkInSdk(early.deps, { ...fork(early), parentSessionId: PARENT })).toBe("stopped");
    expect(early.started).toHaveLength(0);
    expect(early.events).toEqual(["hold", "release"]);
    // The kill comes while the host starts: the pre-check passed, the run finished, the answer is "superseded".
    let calls = 0;
    const late = stub({ sdkParents: [PARENT], duringTransfer: async <T,>(run: () => Promise<T>) => { const out = await run(); return ++calls === 1 ? out : ("superseded" as const); } });
    expect(await startForkInSdk(late.deps, { ...fork(late), parentSessionId: PARENT })).toBe("stopped");
    expect(late.started).toHaveLength(1);
    expect(late.stopped).toEqual([["forkConv", { forget: true }]]);
    expect(late.delivered).toHaveLength(0);
    expect(late.events).toEqual(["hold", "start", "release"]);
    early.cleanup(); late.cleanup();
  });

  test("the account is held for the checks and the start, and let go before the message is sent", async () => {
    const s = stub({ sdkParents: [PARENT] });
    s.deps.backend.deliver = async () => { s.events.push("deliver"); return "sent"; };
    await startForkInSdk(s.deps, { ...fork(s, { content: "hi" }), parentSessionId: PARENT });
    expect(s.events).toEqual(["hold", "start", "release", "deliver"]);
    s.cleanup();
  });
});

describe("sendToSdkHost", () => {
  test("a message with no id of its own is named by its content, so a repeat is the same message", async () => {
    const sent: string[] = [];
    const backend = { sessionFor: () => FORK, deliver: async (_c: string, id: string) => { sent.push(id); return "sent" as const; } };
    await sendToSdkHost(backend, "c", "other", "same text");
    await sendToSdkHost(backend, "c", "other", "same text");
    await sendToSdkHost(backend, "c", "other", "another text");
    await sendToSdkHost(backend, "c", "other", "");
    expect(sent).toHaveLength(3);
    expect(sent[0]).toBe(sent[1]);
    expect(sent[2]).not.toBe(sent[0]);
  });
});

describe("resumeClaudeInSdk", () => {
  test("a resume with no mode named runs in the machine's default mode, as a tmux resume does", async () => {
    const s = stub();
    await resumeClaudeInSdk(s.deps, { conversationId: "c", sessionId: FORK, cwd: s.dir, binary: "claude" });
    expect(s.started[0].binaryArgs.join(" ")).toContain("--permission-mode bypassPermissions");
    expect(s.started[0].binaryArgs.join(" ")).not.toContain("--effort");
    s.cleanup();
  });
});

// A real parent host and a real fork host, each a process running the replaying fake claude.
describe("a fork against real SDK hosts", () => {
  const worlds: FakeWorld[] = [];
  const backends: ClaudeSdkBackend[] = [];
  afterEach(async () => {
    for (const b of backends.splice(0)) for (const c of b.conversations()) await b.stop(c, { forget: true });
    for (const w of worlds.splice(0)) w.cleanup();
  });
  const T = 600_000;

  test("the fork runs in its own host beside the parent's, takes its first message once, and a second command starts nothing", async () => {
    const world = fakeWorld(["text", "text"]);
    worlds.push(world);
    const deps: ClaudeSdkBackendDeps = {
      log: () => {},
      castArgv: () => [process.execPath, path.join(import.meta.dir, "..", "main.ts")],
      shellPrefix: () => "",
      activity: () => {},
      permission: () => new Promise(() => {}),
      turnError: () => {},
      stopped: () => {},
      tooOld: () => {},
      sessionChanged: () => {},
      resumed: () => {},
      transcriptHas: async () => false,
      mayResume: async () => true,
      resumeAccount: async (_c, saved) => ({ account: saved }),
      resumeModelEffort: () => ({ model: [], effort: [] }),
      resumeCwd: async (_c, _s, cwd) => ({ cwd }),
      transcriptExists: () => true,
    };
    const backend = new ClaudeSdkBackend(deps, world.hostDir, { noLaunchd: true });
    backends.push(backend);
    await backend.start("parentConv", world.spec({ conversationId: "parentConv" }));
    const parentSession = world.spec().sessionId;

    const file = transcript(world.dir, "default");
    const forkSession = path.basename(file, ".jsonl");
    const s = stub();
    s.cleanup();
    const d: SdkForkDeps = {
      ...s.deps,
      backend,
      findSession: (id) => (id === forkSession ? { path: file } : null),
      start: async (o) => { await backend.start(o.conversationId, world.spec({ conversationId: o.conversationId, sessionId: o.sessionId, resume: true, args: o.binaryArgs })); },
    };
    const input = { conversationId: "forkConv", sessionId: forkSession, cwd: world.spec().cwd, transcriptPath: file, content: "Reply with exactly the word pong and nothing else.", messageId: "seed-1", parentSessionId: parentSession };
    expect(await startForkInSdk(d, input)).toBe("started");
    expect(backend.owns("forkConv")).toBe(true);
    expect(backend.sessionFor("forkConv")).toBe(forkSession);
    expect(backend.sessionFor("parentConv")).toBe(parentSession);

    // The seed message went in with the start, and the same one again as a redelivered command sends it: Claude gets it once.
    await until(() => world.fakeLog().some((l) => l.startsWith("user ")), 240_000, "the seed message");
    expect(await startForkInSdk(d, input)).toBe("owned");

    const log = world.fakeLog();
    expect(log.filter((l) => l.startsWith("spawn "))).toHaveLength(2);
    expect(log.filter((l) => l.startsWith("user "))).toHaveLength(1);
    expect(log.find((l) => l.startsWith("spawn 1"))).toContain(`--resume=${forkSession}`);
  }, T);
});
