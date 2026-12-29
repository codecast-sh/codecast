// FIRST import: it moves this process onto a private tmux server before daemon.js
// snapshots the environment.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hibernationConcurrencyForTests as h, resolveLiveTmuxTarget, setSyncServiceForTests, trackSessionPaneForTests } from "./daemon.js";
import { deviceId } from "./remote/device.js";
import { defaultConfigDir } from "./config/configDir.js";
import { cleanupShimScript, installNamedClaude, writeShimScript } from "./test-helpers/fakeClaudeShim.js";
import { waitFor } from "./test-helpers/messagingHarness.js";
import { hasTmux, tmuxRun } from "./tmux.js";

// Copying a session inside a live pane moves one claude process from the
// original's id to the copy's. The copy's registration is then newer than the
// daemon's claim index, which may be up to a minute old and still name the
// original. A send to the copy has to reach that process, not start another.
//
// The index is module state, so every case first looks a session up: from then
// on the index is in hand and recent, whatever ran earlier in this process.
//
// The transcripts live under a temp HOME of the test's own, never the real
// ~/.claude, which a live daemon on the same machine syncs.

const KEEPALIVE = `cc-copied-keepalive-${process.pid}`;
const TIMEOUT = 60_000;

describe.skipIf(!hasTmux())("a session copied inside a live pane", () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "copied-session-")));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "copied-session-home-")));
  const bin = path.join(cwd, "bin");
  const argsFile = path.join(cwd, "args");
  const realHome = process.env.HOME;
  const realPath = process.env.PATH;
  const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const registry = path.join(defaultConfigDir(), "session-registry");
  const shim = writeShimScript({ sessionId: crypto.randomUUID() });
  const ids: string[] = [];
  const panes: string[] = [];

  const launches = (): string[] => (fs.existsSync(argsFile) ? fs.readFileSync(argsFile, "utf-8").trim().split("\n") : []);
  const claimFile = (id: string) => path.join(registry, `${id}.json`);
  const paneOf = async (id: string) => (await resolveLiveTmuxTarget(undefined, id, "claude")).tmuxTarget?.split(":")[0] ?? null;

  beforeAll(() => {
    // The daemon roots its transcript lookups at process.env.HOME on each call.
    process.env.HOME = home;
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(registry, { recursive: true });
    // The daemon runs the claude it finds on its own PATH, by absolute path on
    // macOS, so the stand-in leads that PATH too: the installed claude never runs.
    process.env.PATH = `${bin}:${realPath}`;
    installNamedClaude(bin, argsFile, shim);
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    tmuxRun(["set-option", "-g", "default-command", `PATH='${bin}':"$PATH" HOME='${home}' exec bash --norc --noprofile`]);
  });

  afterAll(() => {
    const names = (tmuxRun(["list-sessions", "-F", "#{session_name}"]).stdout?.toString() ?? "").split("\n");
    for (const name of names) {
      if (panes.includes(name) || ids.some((id) => name.endsWith(id.slice(0, 8)))) tmuxRun(["kill-session", "-t", name]);
    }
    tmuxRun(["set-option", "-gu", "default-command"]);
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    for (const id of ids) {
      trackSessionPaneForTests(id, null);
      fs.rmSync(claimFile(id), { force: true });
    }
    cleanupShimScript(shim);
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    process.env.PATH = realPath;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function newSession(ranIn = cwd): string {
    const id = crypto.randomUUID();
    ids.push(id);
    fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), `${JSON.stringify({
      type: "user", uuid: crypto.randomUUID(), parentUuid: null, sessionId: id, cwd: ranIn,
      timestamp: new Date().toISOString(), message: { role: "user", content: "hello" },
    })}\n`);
    return id;
  }

  /** One live claude started as `original`; `claim` writes what its SessionStart hook would. */
  async function liveClaude(ranIn = cwd) {
    fs.rmSync(argsFile, { force: true });
    const original = newSession(ranIn);
    const pane = `cc-own-${original.slice(0, 8)}`;
    panes.push(pane);
    expect(tmuxRun(["new-session", "-d", "-s", pane, "-c", cwd, `PATH='${bin}':"$PATH" HOME='${home}' exec '${bin}/claude' --resume ${original}`]).status).toBe(0);
    await waitFor(() => launches().length === 1, { timeoutMs: 10_000, label: "the first claude" });
    const [pid, tty] = tmuxRun(["display-message", "-p", "-t", pane, "#{pane_pid} #{pane_tty}"]).stdout!.toString().trim().split(" ");
    const startedAt = Math.floor(Date.now() / 1000);
    // `order` keeps the claims apart: a claim's ts is in whole seconds.
    const claim = (id: string, order: number) =>
      fs.writeFileSync(claimFile(id), JSON.stringify({ pid: Number(pid), tty, ts: startedAt + order, term: "tmux" }));
    claim(original, 0);
    expect(await paneOf(original)).toBe(pane);
    return { original, pane, claim };
  }

  // Resume and `cast wake` name no agent for a Claude session, and the web sends Resume by itself for a waiting message.
  test("whose folder is gone is left alone while it runs, and says why once it has stopped", async () => {
    const { original, pane } = await liveClaude(path.join(os.tmpdir(), `gone-${process.pid}`, "work"));
    const conversation = `conv-gone-${process.pid}`;
    const shown: Array<{ error?: string; force: boolean }> = [];
    const known: Record<string, unknown> = {
      getConversationOwner: async () => deviceId(), getConversationOwnerInfo: async () => ({ ownerDeviceId: deviceId(), ownerIsRemote: false, ownerOnline: true }),
      setSessionError: async (_: string, error?: string, opts?: { force?: boolean }) => { shown.push({ error, force: !!opts?.force }); },
    };
    // Every other call of the server answers nothing.
    setSyncServiceForTests(new Proxy({}, { get: (_, name) => name === "then" ? undefined : known[String(name)] ?? (async () => null) }) as never);
    const resume = () => h.autoResumeSession(original, "", {}, undefined, conversation, undefined, { userInitiated: true });
    try {
      expect(await resume()).toBe(true);
      expect(shown.filter((s) => s.error)).toEqual([]);

      tmuxRun(["kill-session", "-t", pane]);
      trackSessionPaneForTests(original, null);
      await waitFor(async () => (await paneOf(original)) === null, { timeoutMs: 10_000, label: "the claude to stop" });
      expect(await resume()).toBe(false);
      expect(shown.filter((s) => s.error)).toEqual([{ error: expect.stringContaining("work"), force: true }]);
      expect(launches()).toHaveLength(1);
    } finally {
      setSyncServiceForTests(null);
    }
  }, TIMEOUT);

  test("is found in its live pane under the copy's id, and its registration stays", async () => {
    const { pane, claim } = await liveClaude();
    const copy = newSession();
    claim(copy, 1);
    expect({ pane: await paneOf(copy), claimKept: fs.existsSync(claimFile(copy)) }).toEqual({ pane, claimKept: true });
  }, TIMEOUT);

  test("takes a send to the copy's id without a second claude", async () => {
    const { claim } = await liveClaude();
    const copy = newSession();
    claim(copy, 1);
    await h.autoResumeSession(copy, "a message for the copy", {}, cwd, `conv-copy-${process.pid}`, "claude");
    expect(launches().slice(1).map((args) => args.replace(copy, "<copy>"))).toEqual([]);
  }, TIMEOUT);

  test("is not found under an id the process has since left", async () => {
    const { pane, claim } = await liveClaude();
    const [left, current] = [newSession(), newSession()];
    claim(left, 1);
    claim(current, 2);
    expect({ pane: await paneOf(left), claimKept: fs.existsSync(claimFile(left)) }).toEqual({ pane: null, claimKept: false });
    expect(await paneOf(current)).toBe(pane);
  }, TIMEOUT);

  test("is not found under an id registered before the process started", async () => {
    const { claim } = await liveClaude();
    const earlier = newSession();
    claim(earlier, -3600);
    expect({ pane: await paneOf(earlier), claimKept: fs.existsSync(claimFile(earlier)) }).toEqual({ pane: null, claimKept: false });
  }, TIMEOUT);

  test("keeps its registrations while the registry cannot be read in full", async () => {
    const { pane, claim } = await liveClaude();
    const [older, copy] = [newSession(), newSession()];
    claim(older, -1);
    claim(copy, 1);
    const unreadable = newSession();
    fs.writeFileSync(claimFile(unreadable), "{");
    try {
      expect({ pane: await paneOf(copy), claimKept: fs.existsSync(claimFile(copy)) }).toEqual({ pane, claimKept: true });
      expect({ pane: await paneOf(older), claimKept: fs.existsSync(claimFile(older)) }).toEqual({ pane: null, claimKept: true });
    } finally {
      fs.rmSync(claimFile(unreadable), { force: true });
    }
  }, TIMEOUT);
});
