// A fork opens on its parent's backend: the decision with stub deps, then a
// fork against real SDK hosts running the replaying fake claude.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "./backend.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { forkBackend, forkResumeOption, resumeClaudeInSdk, startForkInSdk, type SdkForkDeps, type SdkStartArgs } from "./forkHost.js";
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

function stub(over: Partial<SdkForkDeps> & { sdkParents?: string[]; localSessions?: Record<string, string>; owned?: string[] } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "forkhost-"));
  const started: SdkStartArgs[] = [];
  const owned = new Set(over.owned ?? []);
  const sessions: Record<string, string> = { [FORK]: transcript(dir, "plan"), ...over.localSessions };
  const deps: SdkForkDeps = {
    config: {},
    profile: async () => null,
    profileModel: () => [],
    pin: async () => ({ cc_account: "work", cc_account_auto: true }),
    sanitize: (a) => a,
    start: async (o) => { started.push(o); owned.add(o.conversationId); },
    backend: {
      owns: (c) => owned.has(c),
      conversationForSession: (s) => (over.sdkParents?.includes(s) ? "parentConv" : undefined),
    },
    allowed: async () => true,
    findSession: (s) => (sessions[s] ? { path: sessions[s], agentType: "claude" } : null),
    resolveCwd: async ({ recordedCwd, cwdOverride }) => cwdOverride ?? recordedCwd ?? null,
    binary: () => "/usr/bin/claude",
    refusal: async () => null,
    effort: async () => "high",
    log: () => {},
    ...over,
  };
  return { deps, started, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const fork = (over: { parentSessionId?: string; conversationId?: string; cwdOverride?: string } = {}) => ({ conversationId: "forkConv", sessionId: FORK, ...over });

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
  test("a plain Claude fork carries its parent, a fork that names none carries none", () => {
    expect(forkResumeOption({ fork: true, parent_session_id: PARENT }, "claude")).toEqual({ sdkFork: { parentSessionId: PARENT } });
    expect(forkResumeOption({ fork: true }, "claude")).toEqual({ sdkFork: { parentSessionId: undefined } });
  });

  test("a restart, an agent switch and a fork into another agent keep their usual resume", () => {
    expect(forkResumeOption({ parent_session_id: PARENT }, "claude")).toEqual({});
    expect(forkResumeOption({ fork: true, switch_agent: true, parent_session_id: PARENT }, "claude")).toEqual({});
    for (const agent of ["codex", "opencode", "grok", "cursor"]) expect(forkResumeOption({ fork: true, parent_session_id: PARENT }, agent)).toEqual({});
  });
});

describe("startForkInSdk", () => {
  test("a fork of an SDK parent starts an SDK host for the fork's own session, in the folder it resumes in", async () => {
    const s = stub({ sdkParents: [PARENT] });
    expect(await startForkInSdk(s.deps, fork({ parentSessionId: PARENT, cwdOverride: s.dir }))).toBe("started");
    expect(s.started).toHaveLength(1);
    expect(s.started[0]).toMatchObject({ conversationId: "forkConv", sessionId: FORK, cwd: s.dir, binary: "/usr/bin/claude", transcriptPath: path.join(s.dir, "projects", claudeProjectDirName(s.dir), `${FORK}.jsonl`) });
    s.cleanup();
  });

  test("a fork that resumes in another folder than its transcript records gets the transcript there", async () => {
    const s = stub({ sdkParents: [PARENT] });
    const elsewhere = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "forkhost-cwd-"));
    await startForkInSdk(s.deps, fork({ parentSessionId: PARENT, cwdOverride: elsewhere }));
    const moved = path.join(s.dir, "projects", claudeProjectDirName(elsewhere), `${FORK}.jsonl`);
    expect(s.started[0]).toMatchObject({ cwd: elsewhere, transcriptPath: moved });
    expect(fs.existsSync(moved)).toBe(true);
    fs.rmSync(elsewhere, { recursive: true, force: true });
    s.cleanup();
  });

  test("model, effort, permission mode, account and profile ride the start as a tmux resume carries them", async () => {
    const profile = { id: "p1", model: "opus" } as never;
    const s = stub({ sdkParents: [PARENT], profile: async () => profile, profileModel: (_f, m) => ["--model", m ?? ""] });
    await startForkInSdk(s.deps, fork({ parentSessionId: PARENT }));
    const o = s.started[0];
    // The mode is the transcript's own (plan), not the machine default (bypass).
    expect(o.binaryArgs).toContain("plan");
    expect(o.binaryArgs.join(" ")).toContain("--permission-mode plan");
    expect(o.binaryArgs.join(" ")).toContain("--effort high");
    expect(o.binaryArgs.join(" ")).toContain("--model opus");
    expect(o.binaryArgs.join(" ")).toContain(`--session-id ${FORK}`);
    expect(o).toMatchObject({ account: "work", accountPinBy: "machine", claudeProfile: profile });
    s.cleanup();
  });

  test("a fork of a tmux parent stays in tmux, and so does one whose host would not be allowed", async () => {
    const tmux = stub({ localSessions: { [PARENT]: "/x/parent.jsonl" } });
    expect(await startForkInSdk(tmux.deps, fork({ parentSessionId: PARENT }))).toBe("tmux");
    expect(tmux.started).toHaveLength(0);
    const refused = stub({ sdkParents: [PARENT], allowed: async () => false });
    expect(await startForkInSdk(refused.deps, fork({ parentSessionId: PARENT }))).toBe("tmux");
    expect(refused.started).toHaveLength(0);
    tmux.cleanup(); refused.cleanup();
  });

  test("a fork that names no parent, or whose parent is elsewhere, follows the machine default", async () => {
    const dflt = (claude_backend: "sdk" | "tmux", over: Parameters<typeof stub>[0] = {}) => stub({ config: { claude_backend }, ...over });
    const none = dflt("tmux");
    expect(await startForkInSdk(none.deps, fork())).toBe("tmux");
    const sdk = dflt("sdk");
    expect(await startForkInSdk(sdk.deps, fork())).toBe("started");
    const away = dflt("sdk");
    expect(await startForkInSdk(away.deps, fork({ parentSessionId: PARENT }))).toBe("started");
    for (const x of [none, sdk, away]) x.cleanup();
  });

  test("an SDK that is refused, or does not come up, leaves the fork to tmux", async () => {
    const old = stub({ sdkParents: [PARENT], refusal: async () => "Claude Code 2.0.0 is older than 2.1.248" });
    expect(await startForkInSdk(old.deps, fork({ parentSessionId: PARENT }))).toBe("tmux");
    expect(old.started).toHaveLength(0);
    const down = stub({ sdkParents: [PARENT], start: async () => { throw new Error("host did not start"); } });
    expect(await startForkInSdk(down.deps, fork({ parentSessionId: PARENT }))).toBe("tmux");
    old.cleanup(); down.cleanup();
  });

  test("a fork whose transcript is not written yet, or whose folder is refused, waits for the tmux path", async () => {
    const early = stub({ sdkParents: [PARENT], localSessions: {} });
    early.deps.findSession = () => null;
    expect(await startForkInSdk(early.deps, fork({ parentSessionId: PARENT }))).toBe("tmux");
    const nofolder = stub({ sdkParents: [PARENT], resolveCwd: async () => null });
    expect(await startForkInSdk(nofolder.deps, fork({ parentSessionId: PARENT }))).toBe("tmux");
    expect(early.started.length + nofolder.started.length).toBe(0);
    early.cleanup(); nofolder.cleanup();
  });

  test("a host already running the fork is resumed, never started beside", async () => {
    const s = stub({ sdkParents: [PARENT], owned: ["forkConv"] });
    expect(await startForkInSdk(s.deps, fork({ parentSessionId: PARENT }))).toBe("owned");
    expect(s.started).toHaveLength(0);
    s.cleanup();
  });

  test("the fast path and the deferred resume arriving together start one host", async () => {
    const s = stub({ sdkParents: [PARENT] });
    const gate = Promise.withResolvers<void>();
    const slow = s.deps.start;
    s.deps.start = async (o) => { await gate.promise; await slow(o); };
    const first = startForkInSdk(s.deps, fork({ parentSessionId: PARENT }));
    const second = startForkInSdk(s.deps, fork({ parentSessionId: PARENT }));
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual(["started", "started"]);
    expect(s.started).toHaveLength(1);
    // A later redelivery sees the host.
    expect(await startForkInSdk(s.deps, fork({ parentSessionId: PARENT }))).toBe("owned");
    expect(s.started).toHaveLength(1);
    s.cleanup();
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
    const s = stub({ localSessions: { [forkSession]: file } });
    s.cleanup();
    const d: SdkForkDeps = {
      ...s.deps,
      backend,
      findSession: (id) => (id === forkSession ? { path: file, agentType: "claude" } : null),
      resolveCwd: async () => world.spec().cwd,
      start: async (o) => { await backend.start(o.conversationId, world.spec({ conversationId: o.conversationId, sessionId: o.sessionId, resume: true, args: o.binaryArgs })); },
    };
    const input = { conversationId: "forkConv", sessionId: forkSession, parentSessionId: parentSession };
    expect(await startForkInSdk(d, input)).toBe("started");
    expect(backend.owns("forkConv")).toBe(true);
    expect(backend.sessionFor("forkConv")).toBe(forkSession);
    expect(backend.sessionFor("parentConv")).toBe(parentSession);

    // The seed message, and the same one again as the deferred resume re-sends it: Claude gets it once.
    await backend.deliver("forkConv", "seed-1", "Reply with exactly the word pong and nothing else.");
    await backend.deliver("forkConv", "seed-1", "Reply with exactly the word pong and nothing else.");
    await until(() => world.fakeLog().some((l) => l.startsWith("user ")), 240_000, "the seed message");
    expect(await startForkInSdk(d, input)).toBe("owned");

    const log = world.fakeLog();
    expect(log.filter((l) => l.startsWith("spawn "))).toHaveLength(2);
    expect(log.filter((l) => l.startsWith("user "))).toHaveLength(1);
    expect(log.find((l) => l.startsWith("spawn 1"))).toContain(`--resume=${forkSession}`);
  }, T);
});
