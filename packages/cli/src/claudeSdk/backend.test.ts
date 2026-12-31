// The daemon's side of the SDK backend, with real host processes running the
// real SDK against the replaying fake claude (testing/fakeClaude.ts).

import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { START_PAUSE_MAX_MS, imagesFromTags, type ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "./backend.js";
import { backends, castArgv, makeBackend, T, useBackends, worlds } from "../test-helpers/sdkBackendWorld.js";
import { cutDaemon } from "../test-helpers/cutDaemon.js";
import { fakeWorld, until } from "./testing/harness.js";
import { sdkHostPaths } from "./paths.js";
import { ClaudeProfileLookupError, ClaudeProfileUnavailableError } from "../claudeProfileLaunch.js";
import { ProfileNotSharedError } from "../profileShared.js";
import { MINIMUM_CLAUDE_VERSION } from "./session.js";
import { cannotStart, claudeTooOld, plainStartTrouble } from "./startFailure.js";
import { endResumeParks, noteResumeFailure, RESUME_PARK_AFTER, resumeParkRemainingMs } from "../pendingPromptHold.js";

useBackends();

describe("ClaudeSdkBackend", () => {
  test("start, deliver, and a turn reported as hook-shaped activity", async () => {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const b = makeBackend(world);
    await b.backend.start("conv1", world.spec());
    expect(b.backend.owns("conv1")).toBe(true);
    expect(b.backend.conversationForSession(world.spec().sessionId)).toBe("conv1");
    await b.backend.deliver("conv1", "m1", "Reply with exactly the word pong and nothing else.");
    await until(() => b.activity.some((a) => a.status === "idle" && a.turnCompletedAt), 240_000, "turn end");
    expect(b.activity.map((a) => a.status)).toContain("thinking");
  }, T);

  test("a message that arrives while the host boots waits for it, and no second host starts", async () => {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const b = makeBackend(world);
    const starting = b.backend.start("conv1", world.spec());
    await b.backend.deliver("conv1", "m1", "Reply with exactly the word pong and nothing else.");
    await starting;
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(world.fakeLog().filter((l) => l.startsWith("spawn ")).length).toBe(1);
  }, T);

  test("a start racing a resume leaves one host, not two", async () => {
    const world = fakeWorld(["interrupt", "text", "text"]);
    worlds.push(world);
    const b = makeBackend(world);
    await b.backend.start("conv1", world.spec());
    await b.backend.deliver("conv1", "m1", "sleep");
    await until(() => b.activity.some((a) => a.status === "working"), 240_000, "working");
    const { readHostState } = await import("./client.js");
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");
    await until(() => b.stopped.length, 60_000, "gone");
    const fresh = { ...world.spec(), sessionId: crypto.randomUUID() };
    await Promise.all([b.backend.deliver("conv1", "m2", "resume me").catch(() => {}), b.backend.start("conv1", fresh)]);
    const { spawnSync } = await import("node:child_process");
    const hosts = spawnSync("/usr/bin/pgrep", ["-f", `_claude-sdk-host ${world.hostDir}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    expect(hosts.length).toBe(1);
    expect(b.backend.sessionFor("conv1")).toBe(fresh.sessionId);
  }, T);

  test("a poll answer that arrives right after a daemon restart reaches the open question", async () => {
    const world = fakeWorld(["ask"]);
    worlds.push(world);
    const first = makeBackend(world);
    await first.backend.start("conv1", world.spec());
    await first.backend.deliver("conv1", "m1", "ask me");
    await until(() => first.activity.some((a) => a.message === "AskUserQuestion"), 240_000, "question");
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);
    // No reattachAll first: the delivery itself attaches.
    const second = makeBackend(world);
    expect(await second.backend.deliver("conv1", "m2", JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Blue" }))).toBe("answered");
    await until(() => second.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
  }, T);

  test("a Claude that never finishes starting fails the start, and its host is stopped", async () => {
    const world = fakeWorld(["hang"], {}, "hang");
    worlds.push(world);
    const b = makeBackend(world);
    await expect(b.backend.start("conv1", world.spec())).rejects.toThrow(/did not finish starting/);
    expect(b.backend.owns("conv1")).toBe(false);
    const { spawnSync } = await import("node:child_process");
    expect(spawnSync("/usr/bin/pgrep", ["-f", `_claude-sdk-host ${world.hostDir}`]).status).toBe(1);
  }, T);

  test("a pick that names no option dismisses the question instead of leaving Claude waiting", async () => {
    const world = fakeWorld(["ask"]);
    worlds.push(world);
    const b = makeBackend(world);
    await b.backend.start("conv1", world.spec());
    await b.backend.deliver("conv1", "m1", "ask me");
    await until(() => b.activity.some((a) => a.message === "AskUserQuestion"), 240_000, "question");
    expect(await b.backend.deliver("conv1", "m2", JSON.stringify({ __cc_poll: true, keys: ["9"] }))).toBe("answered");
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
  }, T);

  test("a provider profile stays with the session when a restarted daemon resumes it", async () => {
    const world = fakeWorld(["text", "text"]);
    worlds.push(world);
    // Claude notes the config dir each process was started under.
    const dirs = path.join(world.dir, "config-dirs");
    const exe = world.spec().executable;
    fs.writeFileSync(exe, fs.readFileSync(exe, "utf8").replace("\n", `\necho "$CLAUDE_CONFIG_DIR" >> ${JSON.stringify(dirs)}\n`));
    const asked: unknown[] = [];
    const over: Partial<ClaudeSdkBackendDeps> = {
      shellPrefix: async (_account, _agent, _pinBy, spec) => {
        asked.push(spec?.claudeProfile);
        return spec?.claudeProfile ? `export CLAUDE_CONFIG_DIR=/profiles/${spec.claudeProfile.id} && ` : "";
      },
      resumeModelEffort: (_session, _cwd, profile) => ({ model: profile?.model ? ["--model", profile.model] : [], effort: [] }),
    };
    const first = makeBackend(world, undefined, over);
    await first.backend.start("conv1", world.spec({ claudeProfile: { id: "claude-go", model: "glm-5.4" } }));
    await first.backend.deliver("conv1", "m1", "Reply with exactly the word pong and nothing else.");
    await until(() => first.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    const { readHostState } = await import("./client.js");
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");

    const second = makeBackend(world, undefined, over);
    await second.backend.deliver("conv1", "m2", "Reply with exactly the word pong and nothing else.");
    await until(() => second.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(fs.readFileSync(dirs, "utf8").trim().split("\n")).toEqual(["/profiles/claude-go", "/profiles/claude-go"]);
    expect(asked).toEqual([{ id: "claude-go", model: "glm-5.4" }, { id: "claude-go", model: "glm-5.4" }]);
  }, T);

  test("a trigger's pin stays a trigger's when a restarted daemon cannot ask the server for it", async () => {
    const world = fakeWorld(["text", "text"]);
    worlds.push(world);
    const launches: Array<[string | undefined, string | undefined]> = [];
    // The server cannot be asked: the answer is the account the session started with and no word on who chose it.
    const over: Partial<ClaudeSdkBackendDeps> = {
      shellPrefix: async (account, _agent, pinBy) => { launches.push([account, pinBy]); return ""; },
      resumeAccount: async (_c, saved) => ({ account: saved }),
    };
    const first = makeBackend(world, undefined, over);
    await first.backend.start("conv1", world.spec(), "work", "task");
    await first.backend.deliver("conv1", "m1", "Reply with exactly the word pong and nothing else.");
    await until(() => first.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    const { readHostState } = await import("./client.js");
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");

    const second = makeBackend(world, undefined, over);
    await second.backend.deliver("conv1", "m2", "Reply with exactly the word pong and nothing else.");
    await until(() => second.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(launches).toEqual([["work", "task"], ["work", "task"]]);
  }, T);

  test("an account the machine chose and a person then pinned resumes as the person's, not as the machine's again", async () => {
    const world = fakeWorld(["text", "text"]);
    worlds.push(world);
    const launches: Array<[string | undefined, string | undefined]> = [];
    // The server answers, and says the same account is now a person's pin: "no word" and "a person" differ.
    const over: Partial<ClaudeSdkBackendDeps> = {
      shellPrefix: async (account, _agent, pinBy) => { launches.push([account, pinBy]); return ""; },
      resumeAccount: async (_c, saved) => ({ account: saved, pinBy: "person" }),
    };
    const first = makeBackend(world, undefined, over);
    await first.backend.start("conv1", world.spec(), "work", "machine");
    await first.backend.deliver("conv1", "m1", "Reply with exactly the word pong and nothing else.");
    await until(() => first.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    const { readHostState } = await import("./client.js");
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");

    const second = makeBackend(world, undefined, over);
    await second.backend.deliver("conv1", "m2", "Reply with exactly the word pong and nothing else.");
    await until(() => second.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(launches).toEqual([["work", "machine"], ["work", "person"]]);
  }, T);

  test("a start whose host never comes up leaves no binding behind", async () => {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const b = makeBackend(world, undefined, {}, ["/usr/bin/false"]);
    await expect(b.backend.start("conv1", world.spec())).rejects.toThrow();
    expect(b.backend.owns("conv1")).toBe(false);
  }, T);

  test("a host that died comes back with the environment the row gives now, and does not come back when the row cannot be read", async () => {
    const world = fakeWorld(["text", "text"]);
    worlds.push(world);
    let answer: Record<string, string> | Error = { CODECAST_NO_MEMORY: "1" };
    const b = makeBackend(world, undefined, { transcriptExists: () => false, launchEnv: async (_c, spec) => { if (answer instanceof Error) throw answer; return { ...spec.env, ...answer }; } });
    await b.backend.start("conv1", world.spec());
    expect(b.backend.specFor("conv1")!.env.CODECAST_NO_MEMORY).toBeUndefined();
    const { readHostState } = await import("./client.js");
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");
    await until(() => b.stopped.length, 60_000, "gone");
    answer = new Error("the server did not say");
    await expect(b.backend.deliver("conv1", "m1", "hi")).rejects.toThrow(/did not say/);
    answer = { CODECAST_NO_MEMORY: "1" };
    await b.backend.deliver("conv1", "m2", "Reply with exactly the word pong and nothing else.");
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(b.backend.specFor("conv1")!.env.CODECAST_NO_MEMORY).toBe("1");
  }, T);

  test("a dead host whose session has no transcript starts fresh; a refused resume stays down", async () => {
    const world = fakeWorld(["text", "text"]);
    worlds.push(world);
    let allowed = true;
    const b = makeBackend(world, undefined, { transcriptExists: () => false, mayResume: async () => allowed });
    await b.backend.start("conv1", world.spec());
    const { readHostState } = await import("./client.js");
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");
    await until(() => b.stopped.length, 60_000, "gone");
    allowed = false;
    await expect(b.backend.deliver("conv1", "m1", "hi")).rejects.toThrow(/may not be resumed/);
    allowed = true;
    await b.backend.deliver("conv1", "m2", "Reply with exactly the word pong and nothing else.");
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    const spawns = world.fakeLog().filter((l) => l.startsWith("spawn "));
    expect(spawns.length).toBe(2);
    expect(spawns[1]).toContain(`--session-id=${world.spec().sessionId}`);
  }, T);

  describe("a resume continues the newest of the session's transcripts", () => {
    /** Transcripts of the session in `old` (three days old) and `newest`, and a backend that places them for real. */
    async function twoCopies(old: string, newest: string, world = fakeWorld(["text", "text"])) {
      worlds.push(world);
      const { placeNewestTranscript } = await import("../transcriptCopies.js");
      const { localClaudeProjectDirName } = await import("../projectPathResolver.js");
      const projects = path.join(world.dir, "store", "projects"), sessionId = world.spec().sessionId;
      const at = (cwd: string) => path.join(projects, localClaudeProjectDirName(cwd), `${sessionId}.jsonl`);
      const write = (cwd: string, text: string, daysAgo: number) => {
        fs.mkdirSync(path.dirname(at(cwd)), { recursive: true });
        fs.writeFileSync(at(cwd), text);
        const when = new Date(Date.now() - daysAgo * 86_400_000);
        fs.utimesSync(at(cwd), when, when);
      };
      write(old, "old copy", 3);
      write(newest, "three days on", 0);
      const over = { placeTranscript: async (_c: string, s: string, cwd: string) => { placeNewestTranscript({ sessionId: s, cwd, projectsDirs: [projects], into: projects, log: () => {} }); } };
      return { world, over, text: (cwd: string) => fs.readFileSync(at(cwd), "utf8"), spawns: () => world.fakeLog().filter((l) => l.startsWith("spawn ")).length };
    }

    test("a switch from the terminal into a folder that holds an old copy", async () => {
      const world = fakeWorld(["text"]);
      const c = await twoCopies(world.spec().cwd, path.join(world.dir, "moved"), world);
      const b = makeBackend(world, undefined, c.over);
      await b.backend.start("conv1", world.spec({ resume: true }));
      expect(c.text(world.spec().cwd)).toBe("three days on");
      expect(c.spawns()).toBe(1);
    }, T);

    test("a host whose folder is gone, placed in one that holds an old copy", async () => {
      const world = fakeWorld(["text", "text"]);
      const home = world.spec().cwd, worktree = path.join(world.dir, "worktree");
      const c = await twoCopies(home, worktree, world);
      fs.mkdirSync(worktree);
      const b = makeBackend(world, undefined, { ...c.over, resumeCwd: async () => ({ cwd: home }) });
      await b.backend.start("conv1", world.spec({ cwd: worktree }));
      const { readHostState } = await import("./client.js");
      process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");
      await until(() => b.stopped.length, 60_000, "gone");
      fs.rmSync(worktree, { recursive: true, force: true });
      expect(await b.backend.ensure("conv1", { userInitiated: true })).not.toBeNull();
      expect(c.text(home)).toBe("three days on");
    }, T);

    test("no host starts on an old copy the newest could not replace", async () => {
      const world = fakeWorld(["text"]);
      const home = world.spec().cwd;
      const c = await twoCopies(home, path.join(world.dir, "moved"), world);
      const b = makeBackend(world, undefined, c.over);
      const copy = spyOn(fs, "copyFileSync").mockImplementation(() => { throw new Error("ENOSPC: no space left on device"); });
      try { await expect(b.backend.start("conv1", world.spec({ resume: true }))).rejects.toThrow("ENOSPC"); } finally { copy.mockRestore(); }
      expect(c.text(home)).toBe("old copy");
      expect(c.spawns()).toBe(0);
    }, T);
  });

  test("a resume whose folder was torn down runs where resumeCwd places it, or refuses", async () => {
    const world = fakeWorld(["text", "text"]);
    worlds.push(world);
    const { mkdirSync, realpathSync, rmSync } = await import("node:fs");
    const worktree = path.join(world.dir, "worktree");
    mkdirSync(worktree);
    let place: { cwd: string } | { refused: string } = { refused: "no checkout here for it" };
    const asked: string[] = [];
    const b = makeBackend(world, undefined, { transcriptExists: () => false, resumeCwd: async (_c, _s, cwd) => { asked.push(cwd); return place; } });
    await b.backend.start("conv1", world.spec({ cwd: worktree }));
    const { readHostState } = await import("./client.js");
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");
    await until(() => b.stopped.length, 60_000, "gone");
    rmSync(worktree, { recursive: true, force: true });
    await expect(b.backend.deliver("conv1", "m1", "hi")).rejects.toThrow(/could not start: no checkout here/);
    expect(world.fakeLog().filter((l) => l.startsWith("spawn ")).length).toBe(1);
    place = { cwd: world.spec().cwd };
    await b.backend.deliver("conv1", "m2", "Reply with exactly the word pong and nothing else.");
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(asked).toEqual([worktree, worktree]);
    const spawns = world.fakeLog().filter((l) => l.startsWith("spawn "));
    expect(spawns.length).toBe(2);
    expect(spawns[1]).toContain(`cwd=${realpathSync(world.spec().cwd)} `);
    expect(b.backend.specFor("conv1")?.cwd).toBe(world.spec().cwd);
  }, T);

  test("a permission prompt is answered through the card the daemon opens", async () => {
    const world = fakeWorld(["tool-allow"]);
    worlds.push(world);
    const b = makeBackend(world, () => ({ behavior: "allow" }));
    await b.backend.start("conv1", world.spec());
    await b.backend.deliver("conv1", "m1", "run it");
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(b.permissions.map((p) => p.toolName)).toEqual(["Bash"]);
    expect(b.activity.some((a) => a.status === "permission_blocked")).toBe(true);
  }, T);

  test("the web's poll answer reaches a pending AskUserQuestion", async () => {
    const world = fakeWorld(["ask"]);
    worlds.push(world);
    const b = makeBackend(world);
    await b.backend.start("conv1", world.spec());
    await b.backend.deliver("conv1", "m1", "ask me");
    await until(() => b.activity.some((a) => a.status === "permission_blocked" && a.message === "AskUserQuestion"), 240_000, "question");
    // Questions are not permission cards.
    expect(b.permissions).toEqual([]);
    await b.backend.deliver("conv1", "m2", JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Blue" }));
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
  }, T);

  test("a restarted daemon reattaches and binds to the card already open", async () => {
    const world = fakeWorld(["tool-allow"]);
    worlds.push(world);
    const first = makeBackend(world);
    await first.backend.start("conv1", world.spec());
    await first.backend.deliver("conv1", "m1", "run it");
    await until(() => first.cards.length, 240_000, "card");
    const { readHostState } = await import("./client.js");
    await until(() => readHostState(world.spec().sessionId, world.hostDir)?.pending[0]?.cardId, 60_000, "card id on the host");
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);

    const second = makeBackend(world, () => ({ behavior: "allow" }));
    expect(await second.backend.reattachAll()).toEqual(["conv1"]);
    // The prompt opened before this daemon: its status comes from the host's snapshot.
    expect(second.activity[0]).toMatchObject({ status: "permission_blocked", dialog: true });
    await until(() => second.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(second.permissions.map((p) => p.cardId)).toEqual(["card-1"]);
    expect(second.cards).toEqual([]);
  }, T);

  // 2026-12-08: a Mac's daemon was frozen when 23 sessions were killed, so the
  // kills expired unrun, and each boot re-attached the hosts and kept them going.
  // A Close reaches the machine the same way, so a closed session counts too: the
  // daemon passes its own retired rule (killed, closed or completed).
  // A host the boot could not attach (a loaded machine retries it later) is stopped all the same.
  for (const attach of [true, false]) test(`a restarted daemon stops a ${attach ? "re-attached" : "still unattached"} host whose conversation the server has retired`, async () => {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const first = makeBackend(world);
    await first.backend.start("conv1", world.spec());
    const { hostProcessAlive, readHostState } = await import("./client.js");
    const host = await until(() => readHostState(world.spec().sessionId, world.hostDir), 60_000, "host state");
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);

    const second = makeBackend(world);
    if (attach) expect(await second.backend.reattachAll()).toEqual(["conv1"]);
    const torn: string[] = [];
    const teardown = async (c: string, s: string) => { torn.push(`${c} ${s}`); await second.backend.stop(c, { forget: false }); };
    // Not retired (never killed, or started again, which clears the marks), or no answer from the server: it keeps running.
    expect(await second.backend.stopRetiredHosts(async () => false, teardown)).toEqual([]);
    expect(await second.backend.stopRetiredHosts(async () => { throw new Error("offline"); }, teardown)).toEqual([]);
    expect(torn).toEqual([]);
    expect(await hostProcessAlive(host.pid, world.spec().sessionId, world.hostDir)).toBe(true);
    // Retired while it ran: the daemon's kill teardown stops it.
    expect(await second.backend.stopRetiredHosts(async () => true, teardown)).toEqual(["conv1"]);
    expect(torn).toEqual([`conv1 ${world.spec().sessionId}`]);
    expect(await hostProcessAlive(host.pid, world.spec().sessionId, world.hostDir)).toBe(false);
    // A host that is gone is not stopped again, even when it died leaving its state file.
    expect(await second.backend.stopRetiredHosts(async () => true, teardown)).toEqual([]);
    fs.writeFileSync(sdkHostPaths(world.spec().sessionId, world.hostDir).state, JSON.stringify(host));
    expect(await second.backend.stopRetiredHosts(async () => true, teardown)).toEqual([]);
  }, T);

  // A host this daemon is not attached to is stopped by signal. Its own stop waits up to 10 s for
  // Claude to exit, and a Claude running a background task never does, so the host needs the time
  // to end Claude itself; a wedged host is killed with Claude and everything Claude started.
  for (const wedged of [false, true]) test(`stopping a ${wedged ? "wedged" : "lingering"} host this daemon never attached ends its Claude too`, async () => {
    const world = fakeWorld(["text"], { FAKE_CLAUDE_LINGER_MS: "120000" });
    worlds.push(world);
    const first = makeBackend(world);
    await first.backend.start("conv1", world.spec());
    const { hostProcessAlive, pidAlive, readHostState } = await import("./client.js");
    const host = await until(() => readHostState(world.spec().sessionId, world.hostDir), 60_000, "host state");
    const { descendantRows, snapshotProcessTableAsync } = await import("../processTable.js");
    const claude = descendantRows(await snapshotProcessTableAsync(), host.pid).map((r) => r.pid);
    expect(claude.length).toBeGreaterThan(0);
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);
    if (wedged) process.kill(host.pid, "SIGSTOP");

    const second = makeBackend(world);
    expect(await second.backend.stop("conv1", { forget: false })).toBe(true);
    expect(await hostProcessAlive(host.pid, world.spec().sessionId, world.hostDir)).toBe(false);
    for (const pid of claude) await until(() => !pidAlive(pid), 10_000, `claude ${pid} gone`);
    // A host that ran its own stop ended Claude by SIGTERM; a wedged one never could.
    expect(world.fakeLog().includes("sigterm")).toBe(!wedged);
  }, T);

  // A dead host's pid can come back as another session's host. Reading it as alive sent every
  // delivery to the dead socket for hours, and a stop would have killed the other session's host.
  test("a pid that now belongs to another session's host reads as gone", async () => {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const b = makeBackend(world);
    await b.backend.start("conv1", world.spec());
    const { attachSdkHost, hostProcessAlive, readHostState } = await import("./client.js");
    const host = await until(() => readHostState(world.spec().sessionId, world.hostDir), 60_000, "host state");
    const other = crypto.randomUUID();
    fs.writeFileSync(sdkHostPaths(other, world.hostDir).state, JSON.stringify({ ...host, sessionId: other }));
    expect(await hostProcessAlive(host.pid, world.spec().sessionId, world.hostDir)).toBe(true);
    expect(await hostProcessAlive(host.pid, other, world.hostDir)).toBe(false);
    expect(await attachSdkHost(other, world.hostDir, 1_000)).toBeNull();
  }, T);

  test("a host that died is resumed by the next delivery", async () => {
    const world = fakeWorld(["interrupt", "resume"]);
    worlds.push(world);
    // The server reaps a stopped session's row after an hour, so a resume must register it again.
    const resumed: string[] = [];
    const b = makeBackend(world, undefined, { resumed: (c, sid) => resumed.push(`${c}:${sid}`) });
    await b.backend.start("conv1", world.spec());
    expect(resumed).toEqual([]);
    await b.backend.deliver("conv1", "m1", "sleep");
    await until(() => b.activity.some((a) => a.status === "working"), 240_000, "working");
    const { readHostState } = await import("./client.js");
    process.kill(readHostState(world.spec().sessionId, world.hostDir)!.pid, "SIGKILL");
    await until(() => b.stopped.length, 60_000, "gone");
    expect(b.backend.isRunning("conv1")).toBe(false);
    await b.backend.deliver("conv1", "m2", "What was the code word?");
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "resumed turn end");
    expect(world.fakeLog().filter((l) => l.startsWith("spawn ")).at(-1)).toContain("--resume=");
    expect(resumed).toEqual([`conv1:${world.spec().sessionId}`]);
  }, T);

});

test("imagesFromTags reads each tagged image, skipping unknown types", () => {
  const files: Record<string, string> = { "/tmp/a.png": "png-bytes", "/tmp/b.txt": "x" };
  const images = imagesFromTags("look [Image /tmp/a.png] and [Image /tmp/b.txt]", (p) => Buffer.from(files[p]));
  expect(images).toEqual([{ mediaType: "image/png", data: Buffer.from("png-bytes").toString("base64") }]);
  expect(imagesFromTags("[Image /Users/Jane Doe/a.png] [Image /tmp/a.png]", (p) => Buffer.from(p)).map((i) => Buffer.from(i.data, "base64").toString())).toEqual(["/Users/Jane Doe/a.png", "/tmp/a.png"]);
  // A photo too big for the API rides its tag alone; Claude reads it from the path.
  expect(imagesFromTags("[Image /tmp/big.jpg]", () => Buffer.alloc(4_000_000))).toEqual([]);
});

test("a resume's model and effort replace the start's, and an empty answer keeps them", async () => {
  const { withFlags } = await import("./backend.js");
  const args = ["--permission-mode", "default", "--model", "sonnet", "--effort=low"];
  expect(withFlags(withFlags(args, "--model", ["--model", "opus"]), "--effort", ["--effort", "high"])).toEqual(["--permission-mode", "default", "--model", "opus", "--effort", "high"]);
  expect(withFlags(args, "--model", [])).toEqual(args);
});

test("a saved missing wrapper is ignored on resume and removed from the registry", async () => {
  const world = fakeWorld(["text"]);
  worlds.push(world);
  const spec = world.spec({ resume: true, spawnPrefix: [path.join(world.dir, "removed", "cast"), "_disclaimed", "--"] });
  fs.writeFileSync(path.join(world.hostDir, "conversations.json"), JSON.stringify({ conv1: { sessionId: spec.sessionId, hostId: spec.sessionId, spec } }));
  const b = makeBackend(world);
  const client = await b.backend.ensure("conv1");
  expect(client?.state?.init?.version).toBe("2.1.319");
  expect(b.backend.specFor("conv1")?.spawnPrefix).toBeUndefined();
  const saved = JSON.parse(fs.readFileSync(path.join(world.hostDir, "conversations.json"), "utf8"));
  expect(saved.conv1.spec.spawnPrefix).toBeUndefined();
}, T);

test("a failed start carries its stderr into the daemon's failure reason", async () => {
  const world = fakeWorld([]);
  worlds.push(world);
  const executable = path.join(world.dir, "fails-to-start");
  fs.writeFileSync(executable, "#!/bin/sh\necho 'agent startup diagnostic' >&2\nexit 1\n", { mode: 0o755 });
  const b = makeBackend(world);
  await expect(b.backend.start("conv1", world.spec({ executable }))).rejects.toThrow("agent startup diagnostic");
}, T);

describe("a session that keeps failing to start", () => {
  const TOLD = "Claude is signed out on this machine";
  // No host comes up until `works`; every try at one is counted.
  function broken() {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const spec = world.spec({ resume: true });
    fs.writeFileSync(path.join(world.hostDir, "conversations.json"), JSON.stringify({ conv1: { sessionId: spec.sessionId, hostId: spec.sessionId, spec } }));
    const seen = { tries: 0, works: false, shown: [] as string[], resumed: 0 };
    const b = makeBackend(world, undefined, {
      castArgv: () => { seen.tries++; if (!seen.works) throw new Error("spawn failed\n  Not logged in"); return castArgv; },
      unableToStart: (_c, told) => seen.shown.push(told),
      resumed: () => { seen.resumed++; },
    });
    return { backend: b.backend, seen };
  }

  test("a machine's tries stop for a while and the person is told why; a person's goes at once, and a good start clears it", async () => {
    const { backend, seen } = broken();
    for (let i = 1; i <= RESUME_PARK_AFTER; i++) {
      expect(seen.shown).toEqual([]);
      await expect(i % 2 ? backend.ensure("conv1") : backend.deliver("conv1", `m${i}`, "hi", undefined, { machine: true })).rejects.toMatchObject({ holdReason: TOLD });
    }
    expect(seen.tries).toBe(RESUME_PARK_AFTER);
    expect(seen.shown).toEqual([cannotStart(TOLD)]);
    const wait = resumeParkRemainingMs("conv1");
    expect(wait).toBeGreaterThan(60_000);

    await expect(backend.ensure("conv1")).rejects.toMatchObject({ holdReason: TOLD });
    await expect(backend.deliver("conv1", "wake", "hi", undefined, { machine: true })).rejects.toThrow("could not start");
    expect(seen.tries).toBe(RESUME_PARK_AFTER);

    await expect(backend.deliver("conv1", "typed", "hi")).rejects.toThrow("could not start");
    await expect(backend.ensure("conv1", { userInitiated: true })).rejects.toThrow("could not start");
    expect(seen.tries).toBe(RESUME_PARK_AFTER + 2);
    expect(resumeParkRemainingMs("conv1")).toBeGreaterThan(wait);

    seen.works = true;
    expect(await backend.ensure("conv1", { userInitiated: true })).not.toBeNull();
    expect(resumeParkRemainingMs("conv1")).toBe(0);
    expect(seen.resumed).toBe(1);
  }, T);

  test("a person who asks for the start is told why it failed the first time", async () => {
    const { backend, seen } = broken();
    await expect(backend.ensure("conv1", { userInitiated: true })).rejects.toMatchObject({ told: cannotStart(TOLD) });
    expect(seen.shown).toEqual([cannotStart(TOLD)]);
    expect(resumeParkRemainingMs("conv1")).toBe(0);
  }, T);

  test.each(["Resume", "a typed message", "a new start"])("a Claude Code too old for this backend is told as that, once, on %s, and the session leaves the backend", async (by) => {
    const world = fakeWorld(["text"], { FAKE_CLAUDE_VERSION: "2.1.100" });
    worlds.push(world);
    const spec = world.spec({ resume: true });
    if (by !== "a new start") fs.writeFileSync(path.join(world.hostDir, "conversations.json"), JSON.stringify({ conv1: { sessionId: spec.sessionId, hostId: spec.sessionId, spec } }));
    const said: string[] = [];
    const { backend } = makeBackend(world, undefined, {
      tooOld: (_c, _s, version, minimum) => said.push(claudeTooOld(version, minimum)),
      unableToStart: (_c, told) => said.push(told),
      resumed: () => said.push("resumed"),
    });
    const told = claudeTooOld("2.1.100", MINIMUM_CLAUDE_VERSION);
    // Waiting after earlier failures: the pause is this backend's, so it ends as the session leaves.
    for (let i = 0; i < RESUME_PARK_AFTER; i++) noteResumeFailure("conv1", "an earlier failure", () => {});
    if (by === "a new start") await expect(backend.start("conv1", spec)).rejects.toThrow(told);
    else await expect(by === "Resume" ? backend.ensure("conv1", { userInitiated: true }) : backend.deliver("conv1", "m1", "hi")).rejects.toMatchObject({ told });
    expect(said).toEqual([told]);
    expect(backend.owns("conv1")).toBe(false);
    expect(resumeParkRemainingMs("conv1")).toBe(0);
  }, T);

  test("a Claude Code too old for this backend is told on the session even while it takes a moment to exit", async () => {
    const world = fakeWorld(["text"], { FAKE_CLAUDE_VERSION: "2.1.100", FAKE_CLAUDE_LINGER_MS: "1000" });
    worlds.push(world);
    const spec = world.spec({ resume: true });
    fs.writeFileSync(path.join(world.hostDir, "conversations.json"), JSON.stringify({ conv1: { sessionId: spec.sessionId, hostId: spec.sessionId, spec } }));
    const shown: unknown[] = [];
    let stillUp = false;
    const { backend } = makeBackend(world, undefined, {
      tooOld: (conv, _s, version, minimum) => { stillUp = backend.isRunning(conv); void daemon.showSdkStartRefusal(conv, claudeTooOld(version, minimum)); },
    });
    const daemon = await cutDaemon(["agentRunsHere", "showStartRefusal", "showSdkStartRefusal"], {
      claudeSdkBackend: backend, log: () => {}, logConvexFailure: () => {}, deviceId: () => "this-machine",
      syncServiceRef: { getConversationOwner: async () => "this-machine", setSessionError: async (...args: unknown[]) => { shown.push(args); } },
    });
    const told = claudeTooOld("2.1.100", MINIMUM_CLAUDE_VERSION);
    await expect(backend.deliver("conv1", "m1", "hi")).rejects.toMatchObject({ told });
    expect(stillUp).toBe(true);
    expect(shown).toEqual([["conv1", told, { force: true }]]);
  }, T);

  // The daemon's own functions over `backend`, with a server that keeps what it is told.
  async function refusals(backend: () => ClaudeSdkBackend) {
    const shown: unknown[] = [];
    const daemon = await cutDaemon(["agentRunsHere", "showStartRefusal", "refuseResumeNoLocalCheckout"], {
      get claudeSdkBackend() { return backend(); },
      log: () => {}, logConvexFailure: () => {}, deviceId: () => "this-machine", appServerConversations: new Map(),
      findSessionFile: () => null, resolveLiveTmuxTarget: async () => ({ tmuxTarget: null, proc: null }), folderFetchFailure: () => undefined, remakeFailure: () => undefined,
      syncServiceRef: { getConversationOwner: async () => "this-machine", getProjectInfo: async () => null, setSessionError: async (...args: unknown[]) => { shown.push(args); } },
    });
    return { daemon, shown };
  }

  test("a host that runs without answering is no stopped session: its error is not forced past the heartbeat until it is gone", async () => {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const first = makeBackend(world);
    await first.backend.start("conv1", world.spec());
    const { readHostState } = await import("./client.js");
    const { pid } = readHostState(world.spec().sessionId, world.hostDir)!;
    first.backend.detachAll();
    backends.splice(backends.indexOf(first.backend), 1);
    const { backend } = makeBackend(world);
    (backend as unknown as { launchOpts: { attachTimeoutMs: number } }).launchOpts.attachTimeoutMs = 500;
    const { daemon, shown } = await refusals(() => backend);
    const { sessionId } = world.spec();
    process.kill(pid, "SIGSTOP");
    try {
      const failed = await backend.ensure("conv1", { userInitiated: true }).then(() => "", (err: Error) => err.message);
      expect(failed).toContain("running but not answering");
      await daemon.showStartRefusal("conv1", failed, { sessionId });
      expect(shown.splice(0)).toEqual([["conv1", failed, { force: false }]]);
    } finally {
      process.kill(pid, "SIGCONT");
    }
    await backend.stop("conv1", { forget: false });
    await daemon.showStartRefusal("conv1", "gone", { sessionId });
    expect(shown).toEqual([["conv1", "gone", { force: true }]]);
  }, T);

  test("a delivery to a parked session whose folder is gone shows why, from inside the start", async () => {
    const world = fakeWorld(["text"]);
    worlds.push(world);
    const spec = world.spec({ resume: true, cwd: path.join(world.dir, "gone") });
    fs.writeFileSync(path.join(world.hostDir, "conversations.json"), JSON.stringify({ conv1: { sessionId: spec.sessionId, hostId: spec.sessionId, spec } }));
    const { backend } = makeBackend(world, undefined, {
      resumeCwd: async (conv, session, cwd) => ({ refused: await daemon.refuseResumeNoLocalCheckout(session, conv, cwd, { stopped: true }) }),
    });
    const { daemon, shown } = await refusals(() => backend);
    await expect(backend.deliver("conv1", "m1", "hi")).rejects.toThrow("could not start");
    expect(shown).toEqual([["conv1", expect.stringContaining("gone"), { force: true }]]);
  }, T);

  test.each([new ClaudeProfileUnavailableError("glm"), new ProfileNotSharedError("Not launched: not shared"), new ClaudeProfileLookupError()])("a launch codecast itself refuses keeps its own error and is no failed start: %p", async (refusal) => {
    const { backend, seen } = broken();
    (backend as unknown as { deps: ClaudeSdkBackendDeps }).deps.shellPrefix = async () => { throw refusal; };
    for (let i = 0; i <= RESUME_PARK_AFTER; i++) {
      expect(await (i % 2 ? backend.ensure("conv1", { userInitiated: true }) : backend.deliver("conv1", `m${i}`, "hi")).catch((err) => err)).toBe(refusal);
    }
    expect([resumeParkRemainingMs("conv1"), seen.shown.length, seen.tries]).toEqual([0, 0, 0]);
  }, T);

  test("a fixed cause ends the wait: a sign-in at once, a folder when it is back, anything else within ten minutes", async () => {
    const { backend, seen } = broken();
    for (let i = 0; i < RESUME_PARK_AFTER + 6; i++) await expect(backend.ensure("conv1", { userInitiated: true })).rejects.toThrow("could not start");
    expect(resumeParkRemainingMs("conv1")).toBeGreaterThan(START_PAUSE_MAX_MS - 60_000);
    expect(resumeParkRemainingMs("conv1")).toBeLessThanOrEqual(START_PAUSE_MAX_MS);
    endResumeParks();
    const tries = seen.tries;
    await expect(backend.ensure("conv1")).rejects.toThrow("could not start");
    expect(seen.tries).toBe(tries + 1);

    const cwd = backend.specFor("conv1")!.cwd;
    fs.renameSync(cwd, `${cwd}-away`);
    (backend as unknown as { deps: ClaudeSdkBackendDeps }).deps.resumeCwd = async () => ({ refused: "no checkout here" });
    const shown = seen.shown.length;
    await expect(backend.ensure("conv1", { userInitiated: true })).rejects.toMatchObject({ holdReason: `its folder ${cwd} is not on this machine`, told: "no checkout here" });
    expect(seen.shown).toHaveLength(shown);
    expect(resumeParkRemainingMs("conv1")).toBeGreaterThan(0);
    fs.renameSync(`${cwd}-away`, cwd);
    expect(resumeParkRemainingMs("conv1")).toBe(0);
    seen.works = true;
    expect(await backend.ensure("conv1")).not.toBeNull();
  }, T);

  test("the reason is told in plain words", () => {
    expect([
      plainStartTrouble("Claude Code did not finish starting in its host: exited with code 1\nInvalid API key · Please run /login"),
      plainStartTrouble("Claude SDK host did not start: connect ENOENT /tmp/x.sock\nENOENT: Could not change directory", "grok"),
      plainStartTrouble("Claude SDK host did not start: connect ENOENT /tmp/x.sock", "grok"),
      plainStartTrouble("write failed: ENOSPC: no space left on device"),
      plainStartTrouble("Claude Code did not finish starting in its host: exited with code 1"),
    ]).toEqual([TOLD, "a program or folder Grok needs is missing on this machine", "Grok stops while it is starting", "this machine's disk is full", "Claude stops while it is starting"]);
  });

  test("a resume that is not allowed now is no failed start", async () => {
    const { backend, seen } = broken();
    (backend as unknown as { deps: ClaudeSdkBackendDeps }).deps.mayResume = async () => false;
    for (let i = 0; i <= RESUME_PARK_AFTER; i++) await expect(backend.ensure("conv1")).rejects.toThrow("may not be resumed");
    expect([resumeParkRemainingMs("conv1"), seen.shown.length]).toEqual([0, 0]);
  });
});
