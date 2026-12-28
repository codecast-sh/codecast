// FIRST import: it moves this process onto a private tmux server before daemon.js
// snapshots the environment.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeRemoteCommandForTests, hibernationConcurrencyForTests as h, killLocalPanesForConversation, repairAndResumeSession, resumeOrRepair, RESUME_IN_FLIGHT_TIMEOUT_MS, setSyncServiceForTests, trackSessionPaneForTests } from "./daemon.js";
import { deviceId } from "./remote/device.js";
import { resumeStallsForTests as stalls } from "./resumeClaim.js";
import { cleanupShimScript, installNamedClaude, writeShimScript } from "./test-helpers/fakeClaudeShim.js";
import { waitFor } from "./test-helpers/messagingHarness.js";
import { hasTmux, tmuxRun } from "./tmux.js";

// A resume slower than the in-flight guard is overtaken by a later one. The two
// name their panes from different titles, so tmux does not refuse the second.
// The transcripts live under a temp HOME, as in daemon.forked-resume-pane.e2e.test.ts.

const KEEPALIVE = `cc-overtaken-keepalive-${process.pid}`;

describe.skipIf(!hasTmux())("a resume overtaken by a later one", () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overtaken-resume-")));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overtaken-resume-home-")));
  const bin = path.join(cwd, "bin");
  const argsFile = path.join(cwd, "args");
  const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const shim = writeShimScript({ sessionId: crypto.randomUUID() });
  const realHome = process.env.HOME;
  const realPath = process.env.PATH;
  const ids: string[] = [];

  const launches = (id: string) => (fs.existsSync(argsFile) ? fs.readFileSync(argsFile, "utf-8").split("\n") : []).filter((l) => l.includes(id)).length;
  const newSession = (id: string = crypto.randomUUID()) => {
    ids.push(id);
    fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), `${JSON.stringify({
      type: "user", uuid: crypto.randomUUID(), parentUuid: null, sessionId: id, cwd,
      timestamp: new Date().toISOString(), message: { role: "user", content: "hello" },
    })}\n`);
    return id;
  };
  const resume = (id: string, title?: string) =>
    h.autoResumeSession(id, "", title ? { [id]: title } : {}, cwd, `conv-${id}`, "claude", { userInitiated: true });
  const expireGuard = (id: string) => h.resumeInFlightStarted.set(id, Date.now() - RESUME_IN_FLIGHT_TIMEOUT_MS - 1);
  /** Stalls the first resume to reach this side of the look; the later one passes. */
  const stallFirst = (side: keyof typeof stalls) => {
    let reached = false, open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    stalls[side] = async () => { if (!reached) { reached = true; await gate; } };
    return { reached: () => reached, open };
  };

  /** Runs with an agent that never finishes booting, so its resume is still going when it is stopped. */
  const bootingForever = async (run: () => Promise<void>) => {
    const claude = path.join(bin, "claude"), ready = fs.readFileSync(claude, "utf-8");
    fs.writeFileSync(claude, `#!/bin/bash\necho "$*" >> '${argsFile}'\nexec sleep 300\n`);
    try { await run(); } finally { fs.writeFileSync(claude, ready); }
  };

  beforeAll(() => {
    process.env.HOME = home;
    process.env.PATH = `${bin}:${realPath}`;
    installNamedClaude(bin, argsFile, shim);
    fs.mkdirSync(projectDir, { recursive: true });
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    tmuxRun(["set-option", "-g", "default-command", `PATH='${bin}':"$PATH" HOME='${home}' exec bash --norc --noprofile`]);
  });

  afterEach(() => { delete stalls.beforeLook; delete stalls.afterLook; h.setTransferTouchMs(5_000); });

  afterAll(() => {
    const panes = tmuxRun(["list-sessions", "-F", "#{session_name} #{@codecast_session_id}"]).stdout?.toString() ?? "";
    for (const line of panes.split("\n")) {
      const [name, id] = line.split(" ");
      if (name && id && ids.includes(id)) tmuxRun(["kill-session", "-t", name]);
    }
    tmuxRun(["set-option", "-gu", "default-command"]);
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    for (const id of ids) trackSessionPaneForTests(id, null);
    cleanupShimScript(shim);
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    process.env.PATH = realPath;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  test("before its last look: it waits for the later one and reuses that agent", async () => {
    const id = newSession(), stall = stallFirst("beforeLook");
    const first = resume(id);
    await waitFor(stall.reached, { timeoutMs: 20_000 });
    expireGuard(id);
    const launching = stallFirst("afterLook");
    const second = resume(id, "Hostname check waiting");
    await waitFor(launching.reached, { timeoutMs: 20_000 });
    stall.open();
    await new Promise((r) => setTimeout(r, 3_000));
    expect(launches(id)).toBe(0);
    launching.open();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(launches(id)).toBe(1);
  }, 90_000);

  test("stopped while it waits for the later one: it starts nothing, and nothing repairs it", () => bootingForever(async () => {
    const id = newSession(), stall = stallFirst("beforeLook");
    let repairs = 0;
    const first = resumeOrRepair(id, () => resume(id), async () => { repairs++; return true; });
    await waitFor(stall.reached, { timeoutMs: 20_000 });
    expireGuard(id);
    const launching = stallFirst("afterLook");
    const second = resume(id, "Hostname check waiting");
    await waitFor(launching.reached, { timeoutMs: 20_000 });
    stall.open();
    await new Promise((r) => setTimeout(r, 2_000));
    launching.open();
    await waitFor(() => launches(id) === 1, { timeoutMs: 20_000 });
    expect(await killLocalPanesForConversation(`conv-${id}`, id, "TEST", "ends")).toBe(1);
    expect(await second).toBe(false);
    expect(await first).toBe("cancelled");
    expect(repairs).toBe(0);
    expect(launches(id)).toBe(1);
  }), 120_000);

  // How `cast migrate` stops a session: this machine still owns it, so only the counted stop says it is leaving.
  const panes = (id: string) => (tmuxRun(["list-sessions", "-F", "#{session_name} #{@codecast_session_id}"]).stdout?.toString() ?? "").split("\n").filter((l) => l.includes(` ${id}`));
  type Move = { quiesce: (id: string, named?: string) => Promise<void>; deliver: (id: string, title?: string) => Promise<unknown>; repairs: () => number; command: (name: string, args: object) => Promise<unknown>; onExport: (hook: () => Promise<void>) => void };
  const quiesced = async (run: (move: Move) => Promise<void>) => {
    const reports: string[] = [], at = new Date().toISOString();
    let repairs = 0, exporting = async () => {};
    const server = Bun.serve({ port: 0, fetch: async (r) => {
      if (new URL(r.url).pathname === "/cli/export") {
        await exporting();
        return Response.json({ conversation: { id: "c", title: "t", session_id: "s", agent_type: "claude_code", project_path: cwd, model: null, message_count: 1, started_at: at, updated_at: at },
          messages: [{ role: "user", content: "from the server", timestamp: at }], done: true });
      }
      reports.push(await r.text());
      return Response.json({ claimed: true });
    } });
    const url = `http://127.0.0.1:${server.port}`;
    const configPath = path.join(process.env.CODECAST_DIR!, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({ convex_url: url, site_url: url, auth_token: "t", user_id: "u" }));
    setSyncServiceForTests(new Proxy({}, { get: (_t, k) => k === "then" ? undefined : async () =>
      k === "getConversationOwnerInfo" ? { ownerDeviceId: deviceId(), ownerIsRemote: false } : null }) as any);
    const command: Move["command"] = (name, args) => executeRemoteCommandForTests(`cmd-${name}`, name, { convex_url: url, site_url: url, auth_token: "t" } as any, JSON.stringify(args));
    try {
      await run({
        command,
        quiesce: async (id, named = id) => {
          await command("quiesce_session", { conversation_id: `conv-${id}`, session_id: named, mode: "force" });
          expect(reports.join()).toContain("quiesced");
        },
        // As delivery and resume_session do it: the real resume, then the real repair.
        deliver: (id, title) => resumeOrRepair(id, () => resume(id, title), () => { repairs++; return repairAndResumeSession(id, "", {}, cwd, `conv-${id}`, "claude", { userInitiated: true }); }),
        repairs: () => repairs,
        onExport: (hook) => { exporting = hook; },
      });
    } finally { setSyncServiceForTests(null); server.stop(true); fs.rmSync(configPath, { force: true }); }
  };

  test("quiesced for a move while it waits for the later one: it starts nothing", () => bootingForever(() => quiesced(async ({ quiesce, deliver, repairs }) => {
    const id = newSession(), stall = stallFirst("beforeLook");
    const first = deliver(id);
    await waitFor(stall.reached, { timeoutMs: 20_000 });
    expireGuard(id);
    const launching = stallFirst("afterLook");
    const second = deliver(id, "Hostname check waiting");
    await waitFor(launching.reached, { timeoutMs: 20_000 });
    stall.open();
    await new Promise((r) => setTimeout(r, 2_000));
    launching.open();
    await waitFor(() => launches(id) === 1, { timeoutMs: 20_000 });
    await quiesce(id);
    expect(await Promise.all([first, second])).toEqual(["cancelled", "cancelled"]);
    expect(repairs()).toBe(0);
    expect(launches(id)).toBe(1);
    expect(panes(id)).toEqual([]);
  })), 150_000);

  test("quiesced for a move while its agent boots: nothing repairs it, and nothing keeps its pane alive", () => bootingForever(() => quiesced(async ({ quiesce, deliver, repairs }) => {
    const id = newSession(), only = deliver(id);
    await waitFor(() => launches(id) === 1, { timeoutMs: 20_000 });
    await new Promise((r) => setTimeout(r, 4_000)); // registered, still booting
    await quiesce(id);
    expect(await only).toBe("cancelled");
    expect(repairs()).toBe(0);
    expect(launches(id)).toBe(1);
    expect(panes(id)).toEqual([]);
  })), 90_000);

  test("quiesced for a move during a repair: the transcript stays as it was, and nothing starts", () => quiesced(async ({ quiesce, onExport }) => {
    const id = newSession(), transcript = path.join(projectDir, `${id}.jsonl`), before = fs.readFileSync(transcript, "utf-8");
    onExport(() => quiesce(id));
    expect(await repairAndResumeSession(id, "", {}, cwd, `conv-${id}`, "claude", { userInitiated: true })).toBe(false);
    expect(fs.readFileSync(transcript, "utf-8")).toBe(before);
    expect(launches(id)).toBe(0);
    expect(panes(id)).toEqual([]);
  }), 90_000);

  for (const side of ["beforeLook", "afterLook"] as const) {
    test(`quiesced for a move ${side === "beforeLook" ? "before" : "after"} its last look, with no other resume: it starts nothing`, () => quiesced(async ({ quiesce }) => {
      const id = newSession(), stall = stallFirst(side);
      const only = resumeOrRepair(id, () => resume(id), async () => { throw new Error("repaired"); });
      await waitFor(stall.reached, { timeoutMs: 20_000 });
      await quiesce(id);
      stall.open();
      expect(await only).toBe("cancelled");
      expect(launches(id)).toBe(0);
      expect(panes(id)).toEqual([]);
    }), 90_000);
  }

  const copyId = (id: string) => {
    const file = path.join(process.env.CODECAST_DIR!, "conversations.json");
    const cache: Record<string, string> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : {};
    return Object.keys(cache).find((k) => k !== id && cache[k] === `conv-${id}`);
  };
  // A forked session's first resume runs a copy under a new id, and the server names that one from then on.
  for (const [when, names] of [["after its last look", "new"], ["while its agent boots", "new"], ["while its agent boots", "old"]] as const) {
    test(`a forked session quiesced by its ${names} id ${when}: nothing starts it again`, () => bootingForever(() => quiesced(async ({ quiesce, deliver, repairs }) => {
      const id = newSession(`forked-${crypto.randomUUID()}-${crypto.randomUUID()}`), booting = when === "while its agent boots";
      const stall = booting ? null : stallFirst("afterLook");
      const only = deliver(id);
      await waitFor(() => (stall ? stall.reached() : !!copyId(id) && launches(copyId(id)!) === 1), { timeoutMs: 20_000 });
      const copy = copyId(id)!, before = booting ? 1 : 0;
      ids.push(copy);
      if (booting) await new Promise((r) => setTimeout(r, 4_000)); // registered, still booting
      await quiesce(id, names === "new" ? copy : id);
      expect(panes(copy)).toEqual([]);
      stall?.open();
      expect(await only).toBe("cancelled");
      expect(repairs()).toBe(0);
      expect(launches(copy)).toBe(before);
      expect(panes(copy)).toEqual([]);
    })), 90_000);
  }

  for (const via of ["a delivery", "resume_session"] as const) {
    test(`a forked session asked for by its new id through ${via} while its first resume launches: one agent`, () => quiesced(async ({ deliver, command }) => {
      const id = newSession(`forked-${crypto.randomUUID()}-${crypto.randomUUID()}`), stall = stallFirst("afterLook");
      const first = deliver(id, "Hostname check waiting"); // only this one has a title, so tmux would not refuse the second's pane
      await waitFor(stall.reached, { timeoutMs: 20_000 });
      const copy = copyId(id)!;
      ids.push(copy);
      const second = via === "a delivery"
        ? resumeOrRepair(copy, () => h.autoResumeSession(copy, "", {}, cwd, `conv-${id}`, "claude", { userInitiated: true }), async () => false)
        : command("resume_session", { conversation_id: `conv-${id}`, session_id: copy, project_path: cwd, agent_type: "claude", user_initiated: true });
      await new Promise((r) => setTimeout(r, 3_000));
      expect(launches(copy)).toBe(0);
      stall.open();
      expect(await first).toBe("resumed");
      await second;
      expect(launches(copy)).toBe(1);
      expect(panes(copy).length).toBe(1);
    }), 90_000);
  }

  test("after its last look: the guard is held through the launch, so the later one waits", async () => {
    h.setTransferTouchMs(10);
    const id = newSession(), stall = stallFirst("afterLook");
    const first = resume(id);
    await waitFor(stall.reached, { timeoutMs: 20_000 });
    expireGuard(id);
    await new Promise((r) => setTimeout(r, 100));
    const second = resume(id, "Hostname check waiting");
    await new Promise((r) => setTimeout(r, 3_000));
    expect(launches(id)).toBe(0);
    stall.open();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(launches(id)).toBe(1);
  }, 90_000);
});
