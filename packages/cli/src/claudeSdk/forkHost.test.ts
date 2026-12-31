// A fork opens on its parent's backend: the decision with stub deps, then a
// fork against real SDK hosts running the replaying fake claude. The daemon's
// own wiring (one start inside the fork's resume) is tested by
// daemon.fork-sdk.e2e.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "./backend.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { forkBackend, forkGuard, forkIntentOf, forkResumeOption, noteForkCommand, resumeClaudeInSdk, sendToSdkHost, startForkInSdk, type ForkStartInput, type SdkForkDeps, type SdkStartArgs } from "./forkHost.js";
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
  const owned = new Set(over.owned ?? []);
  const { sdkParents, localSessions, owned: _owned, ...rest } = over;
  const deps: SdkForkDeps = {
    config: {},
    profile: async () => null,
    profileModel: () => [],
    account: async () => ({ account: "work", accountPinBy: "machine" as const }),
    sanitize: (a) => a,
    start: async (o) => { started.push(o); owned.add(o.conversationId); },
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
    livePane: async () => false,
    log: () => {},
    ...rest,
  };
  return { deps, started, delivered, stopped, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

let forks = 0;
/** The fork a resume has settled (its folder, its transcript, what it was asked to say), under a conversation of its own, with the command that asked for it recorded (a parent named, or none). */
const fork = (s: { dir: string }, over: Partial<ForkStartInput> = {}, parent: string | null = PARENT): ForkStartInput => {
  const conversationId = over.conversationId ?? `forkConv-${++forks}`;
  noteForkCommand({ command: "fork_session", args: JSON.stringify({ conversation_id: conversationId, fork: true, ...(parent ? { parent_session_id: parent } : {}) }) });
  return { conversationId, sessionId: FORK, cwd: s.dir, transcriptPath: transcript(s.dir, "plan"), content: "", permissionMode: "plan", ...over };
};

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

describe("noteForkCommand", () => {
  const note = (command: string, args: object, now?: number) => noteForkCommand({ command, args: JSON.stringify(args) }, now);

  test("a fork command records what it asks for, under the conversation, and a record nobody used expires", () => {
    note("fork_session", { conversation_id: "c-note", fork: true, parent_session_id: PARENT }, 1_000);
    expect(forkIntentOf("c-note", 2_000)).toEqual({ parentSessionId: PARENT });
    expect(forkIntentOf("c-note", 1_000 + 10 * 60_000)).toBeUndefined();
    expect(forkIntentOf("c-note", 2_000)).toBeUndefined();
  });

  test("the deferred resume_session of a fork records it too, under the parent's other name", () => {
    note("resume_session", { conversation_id: "c-deferred", fork: true, fork_of_session_id: PARENT, agent_type: "claude_code" });
    expect(forkIntentOf("c-deferred")?.parentSessionId).toBe(PARENT);
  });

  test("a restart, an agent switch, a fork into another agent, another command and a broken command record nothing", () => {
    note("resume_session", { conversation_id: "c-restart", parent_session_id: PARENT });
    note("fork_session", { conversation_id: "c-switch", fork: true, switch_agent: true });
    note("fork_session", { conversation_id: "c-codex", fork: true, agent_type: "codex" });
    note("kill_session", { conversation_id: "c-kill", fork: true });
    note("fork_session", { fork: true });
    noteForkCommand({ command: "fork_session", args: "{not json" });
    noteForkCommand({ command: "fork_session" });
    for (const c of ["c-restart", "c-switch", "c-codex", "c-kill"]) expect(forkIntentOf(c)).toBeUndefined();
  });
});

describe("startForkInSdk", () => {
  test("a fork of an SDK parent starts an SDK host for the fork's own session, in the folder and transcript the resume settled", async () => {
    const s = stub({ sdkParents: [PARENT] });
    const f = fork(s);
    expect(await startForkInSdk(s.deps, f)).toBe("started");
    expect(s.started).toHaveLength(1);
    expect(s.started[0]).toMatchObject({ conversationId: f.conversationId, sessionId: FORK, cwd: s.dir, binary: "/usr/bin/claude", transcriptPath: f.transcriptPath });
    expect(forkIntentOf(f.conversationId)).toBeUndefined();
    s.cleanup();
  });

  test("model, effort, permission mode, account and profile ride the start as a tmux resume carries them", async () => {
    const profile = { id: "p1", model: "opus" } as never;
    const s = stub({ sdkParents: [PARENT], profile: async () => profile, profileModel: (_f, m) => ["--model", m ?? ""] });
    await startForkInSdk(s.deps, fork(s));
    const o = s.started[0];
    // The mode is the transcript's own (plan), not the machine default (bypass).
    expect(o.binaryArgs.join(" ")).toContain("--permission-mode plan");
    expect(o.binaryArgs.join(" ")).toContain("--effort high");
    expect(o.binaryArgs.join(" ")).toContain("--model opus");
    expect(o.binaryArgs.join(" ")).toContain(`--session-id ${FORK}`);
    expect(o).toMatchObject({ account: "work", accountPinBy: "machine", claudeProfile: profile });
    s.cleanup();
  });

  test("a pin a trigger holds stays the trigger's on the fork's host, and no account names no one", async () => {
    for (const account of [{ account: "work", accountPinBy: "task" as const }, { account: undefined }]) {
      const s = stub({ sdkParents: [PARENT], account: async () => account });
      try {
        await startForkInSdk(s.deps, fork(s));
        expect(s.started[0]!.account).toBe(account.account);
        expect(s.started[0]!.accountPinBy).toBe("accountPinBy" in account ? "task" : undefined);
      } finally {
        s.cleanup();
      }
    }
  });

  test("a fork that no command asked for stays in tmux, as does one of a tmux parent or one whose host would be refused", async () => {
    const none = stub({ sdkParents: [PARENT] });
    expect(await startForkInSdk(none.deps, { conversationId: "never-asked", sessionId: FORK, cwd: none.dir, transcriptPath: transcript(none.dir, "plan"), content: "" })).toBe("tmux");
    expect(none.started).toHaveLength(0);
    const tmux = stub({ localSessions: [PARENT] });
    expect(await startForkInSdk(tmux.deps, fork(tmux))).toBe("tmux");
    expect(tmux.started).toHaveLength(0);
    const refused = stub({ sdkParents: [PARENT], refusal: async () => "Claude Code 2.0.0 is older than 2.1.248" });
    expect(await startForkInSdk(refused.deps, fork(refused))).toBe("tmux");
    expect(refused.started).toHaveLength(0);
    for (const x of [none, tmux, refused]) x.cleanup();
  });

  test("a fork that names no parent, or whose parent is elsewhere, follows the machine default", async () => {
    const dflt = (claude_backend: "sdk" | "tmux", over: Over = {}) => stub({ config: { claude_backend }, ...over });
    const none = dflt("tmux");
    expect(await startForkInSdk(none.deps, fork(none, {}, null))).toBe("tmux");
    const sdk = dflt("sdk");
    expect(await startForkInSdk(sdk.deps, fork(sdk, {}, null))).toBe("started");
    const away = dflt("sdk");
    expect(await startForkInSdk(away.deps, fork(away))).toBe("started");
    for (const x of [none, sdk, away]) x.cleanup();
  });

  test("a host that does not come up leaves the fork to tmux, and the fork's record is gone", async () => {
    const down = stub({ sdkParents: [PARENT], start: async () => { throw new Error("host did not start"); } });
    const f = fork(down);
    expect(await startForkInSdk(down.deps, f)).toBe("tmux");
    expect(down.delivered).toHaveLength(0);
    expect(forkIntentOf(f.conversationId)).toBeUndefined();
    down.cleanup();
  });

  test("a host already running the fork is not started again, and the resume's message goes to it", async () => {
    const s = stub({ sdkParents: [PARENT], owned: ["owned-conv"] });
    expect(await startForkInSdk(s.deps, fork(s, { conversationId: "owned-conv", content: "hello", messageId: "m-1" }))).toBe("owned");
    expect(s.started).toHaveLength(0);
    expect(s.delivered).toEqual([["owned-conv", "m-1", "hello"]]);
    s.cleanup();
  });

  test("the message the resume carries reaches the new host once, under its message id", async () => {
    const s = stub({ sdkParents: [PARENT] });
    const f = fork(s, { content: "the seed", messageId: "m-7" });
    expect(await startForkInSdk(s.deps, f)).toBe("started");
    expect(s.delivered).toEqual([[f.conversationId, "m-7", "the seed"]]);
    const quiet = stub({ sdkParents: [PARENT] });
    await startForkInSdk(quiet.deps, fork(quiet));
    expect(quiet.delivered).toHaveLength(0);
    s.cleanup(); quiet.cleanup();
  });

  test("every resume of the fork joins one start, whatever session id it carries, and sends its own text", async () => {
    const s = stub({ sdkParents: [PARENT] });
    const gate = Promise.withResolvers<void>();
    const slow = s.deps.start;
    s.deps.start = async (o) => { await gate.promise; await slow(o); };
    const f = fork(s, { content: "from the command", messageId: "m-a" });
    const first = startForkInSdk(s.deps, f);
    // A delivery under the session id the first resume changed to.
    const second = startForkInSdk(s.deps, { ...f, sessionId: "33333333-3333-4333-8333-333333333333", content: "from a delivery", messageId: "m-b" });
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual(["started", "started"]);
    expect(s.started).toHaveLength(1);
    expect(s.delivered.map(([, id, text]) => [id, text]).sort()).toEqual([["m-a", "from the command"], ["m-b", "from a delivery"]]);
    s.cleanup();
  });

  test("resumes that join a start which ended in tmux go on to tmux, and one that ended stopped stops", async () => {
    for (const [ending, expected] of [[() => { throw new Error("host did not start"); }, "tmux"], [null, "stopped"]] as const) {
      const s = stub({ sdkParents: [PARENT], ...(ending ? { start: async () => { await Promise.resolve(); ending(); } } : { duringTransfer: async <T,>(_run: () => Promise<T>) => "closed" as const }) });
      const f = fork(s);
      const joined = await Promise.all([startForkInSdk(s.deps, f), startForkInSdk(s.deps, { ...f, content: "joined" })]);
      expect(joined).toEqual([expected, expected]);
      expect(s.delivered).toHaveLength(0);
      s.cleanup();
    }
  });

  test("a fork that settled stays settled: a later command for it brings no record back", async () => {
    for (const parent of [PARENT, "a-terminal-parent"]) {
      const s = stub({ sdkParents: [PARENT], localSessions: ["a-terminal-parent"] });
      const f = fork(s, {}, parent);
      expect(await startForkInSdk(s.deps, f)).toBe(parent === PARENT ? "started" : "tmux");
      noteForkCommand({ command: "resume_session", args: JSON.stringify({ conversation_id: f.conversationId, fork: true, fork_of_session_id: PARENT }) });
      expect(forkIntentOf(f.conversationId)).toBeUndefined();
      s.cleanup();
    }
  });

  test("a restart that waits for a start it replaced runs the fork itself", async () => {
    const s = stub({ sdkParents: [PARENT] });
    const f = fork(s);
    const replaced = startForkInSdk({ ...s.deps, duringTransfer: async <T,>(_run: () => Promise<T>) => "superseded" as const }, f);
    const restart = startForkInSdk(s.deps, { ...f, content: "after the restart", messageId: "m-r" });
    expect(await Promise.all([replaced, restart])).toEqual(["stopped", "started"]);
    expect(s.started).toHaveLength(1);
    expect(s.delivered).toEqual([[f.conversationId, "m-r", "after the restart"]]);
    s.cleanup();
  });

  test("a resume that may no longer go on starts no host, and a host it started is stopped and forgotten", async () => {
    const early = stub({ sdkParents: [PARENT], duringTransfer: async <T,>(_run: () => Promise<T>) => "closed" as const });
    expect(await startForkInSdk(early.deps, fork(early))).toBe("stopped");
    expect(early.started).toHaveLength(0);
    // The kill comes while the host starts: the pre-check passed, the run finished, the answer is "superseded".
    let calls = 0;
    const late = stub({ sdkParents: [PARENT], duringTransfer: async <T,>(run: () => Promise<T>) => { const out = await run(); return ++calls === 1 ? out : ("superseded" as const); } });
    expect(await startForkInSdk(late.deps, fork(late))).toBe("stopped");
    expect(late.started).toHaveLength(1);
    expect(late.stopped).toHaveLength(1);
    expect(late.stopped[0]![1]).toEqual({ forget: true });
    expect(late.delivered).toHaveLength(0);
    early.cleanup(); late.cleanup();
  });

  test("a start that throws after the resume was killed ends the resume, and opens no pane", async () => {
    let calls = 0;
    const s = stub({ sdkParents: [PARENT], start: async () => { throw new Error("host timed out"); }, duringTransfer: async <T,>(run: () => Promise<T>) => { calls++; const out = await run(); return calls === 1 ? out : ("superseded" as const); } });
    expect(await startForkInSdk(s.deps, fork(s))).toBe("stopped");
    s.cleanup();
  });

  test("a throw after the host came up stops the host and leaves the fork to tmux, and a host that will not stop is left alone", async () => {
    const throwAfterHost = (stopIt: boolean) => {
      const s = stub({ sdkParents: [PARENT] });
      let owning = false;
      s.deps.start = async (o) => { s.started.push(o); owning = true; throw new Error("binding failed"); };
      s.deps.backend.owns = () => owning;
      s.deps.backend.stop = async (c, opts) => { s.stopped.push([c, opts]); if (!stopIt) throw new Error("will not stop"); owning = false; return true; };
      return s;
    };
    const up = throwAfterHost(true);
    expect(await startForkInSdk(up.deps, fork(up))).toBe("tmux");
    expect(up.stopped).toHaveLength(1);
    const stuck = throwAfterHost(false);
    expect(await startForkInSdk(stuck.deps, fork(stuck))).toBe("stopped");
    up.cleanup(); stuck.cleanup();
  });

  test("a pane that came up while the checks ran gets no host beside it, and every resume is told to use it", async () => {
    const s = stub({ sdkParents: [PARENT], livePane: async () => true });
    const f = fork(s);
    expect(await Promise.all([startForkInSdk(s.deps, f), startForkInSdk(s.deps, { ...f, content: "joined" })])).toEqual(["pane", "pane"]);
    expect(s.started).toHaveLength(0);
    expect(s.delivered).toHaveLength(0);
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
      placeTranscript: async () => {},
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
    const input = fork({ dir: world.dir }, { conversationId: "forkConv", sessionId: forkSession, cwd: world.spec().cwd, transcriptPath: file, content: "Reply with exactly the word pong and nothing else.", messageId: "seed-1" }, parentSession);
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

describe("forkGuard", () => {
  const claim = (stopped: boolean) => { const c = { held: 0, stopped: () => stopped, hold: () => { c.held++; } }; return c; };
  const passes = async <T>(run: () => Promise<T>) => run();

  test("a stop counted on the resume's claim ends the start, though the lifecycle check lets it go on", async () => {
    const c = claim(true);
    expect(await forkGuard({ duringTransfer: passes, claim: c })!(async () => "up")).toBe("closed");
    expect(c.held).toBe(0);
    const s = stub({ sdkParents: [PARENT] });
    try {
      expect(await startForkInSdk({ ...s.deps, duringTransfer: forkGuard({ duringTransfer: passes, claim: c }) }, fork(s))).toBe("stopped");
      expect(s.started).toHaveLength(0);
    } finally {
      s.cleanup();
    }
  });

  test("a resume that goes on holds its session again, and keeps what the wrapper answered", async () => {
    const c = claim(false);
    expect(await forkGuard({ duringTransfer: passes, claim: c })!(async () => "up")).toBe("up");
    expect(c.held).toBe(1);
    expect(await forkGuard({ duringTransfer: async () => "superseded" as const, claim: c })!(async () => "up")).toBe("superseded");
  });

  test("outside a resume there is nothing to guard with", () => {
    expect(forkGuard(undefined)).toBeUndefined();
    expect(forkGuard({ claim: claim(true) })).toBeUndefined();
  });
});
