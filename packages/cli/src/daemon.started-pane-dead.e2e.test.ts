import { killIsolatedTmuxServer } from "./test-helpers/isolatedTmuxServer.js";
import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { injectViaTmux, settleStartedPaneFailure } from "./daemon.js";
import { injectFoundNoAgent } from "./paneLaunch.js";
import { DeliveryEchoLedger } from "./deliveryEchoLedger.js";
import { TmuxDeliveryJournal } from "./tmuxDeliveryJournal.js";
import { tmuxRun } from "./tmux.js";
import { shellQuote, spawnTmuxPane } from "./test-helpers/messagingHarness.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

// ct-105899: a started pane whose launch never started the agent (the shell is
// back at its prompt with the launch error on screen) was kept by every
// delivery retry for 55 minutes. The inject reported "no agent process in the
// pane", a delivery wraps that as a verdict, and the verdict meant "retry into
// this same pane later". Delivery now closes such a pane and falls through to a
// fresh start; a pane whose agent is alive, however slow, stays.

const codecastDir = isolateCodecastDir();
afterAll(() => codecastDir.restore());
afterAll(killIsolatedTmuxServer);

const alive = (session: string) => tmuxRun(["has-session", "-t", session]).status === 0;
const screen = (session: string) => tmuxRun(["capture-pane", "-p", "-J", "-t", session]).stdout ?? "";

// A pane as the daemon makes one: an interactive shell, with a launch line typed into it.
async function paneWithLaunch(name: string, launch: string, ready: (text: string) => boolean): Promise<{ session: string; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-dead-pane-"));
  const session = `cc-claude-test-${name}-${Math.random().toString(36).slice(2, 8)}`;
  spawnTmuxPane({ session, cwd: dir, body: "PS1='$ ' exec bash --norc --noprofile -i" });
  tmuxRun(["send-keys", "-t", session, "-l", launch.replaceAll("$DIR", dir)]);
  tmuxRun(["send-keys", "-t", session, "Enter"]);
  await pollUntil(() => ready(screen(session)), `${name} pane to show its launch`, { ms: 10_000 });
  return { session, dir };
}

async function deliverInto(session: string, dir: string, conversationId: string): Promise<unknown> {
  const journal = new TmuxDeliveryJournal(path.join(dir, "delivery.sqlite"));
  const echoes = new DeliveryEchoLedger(path.join(dir, "echoes.sqlite"));
  try {
    await injectViaTmux(`${session}:0.0`, "Review the change", "claude", { delivery: { messageId: `msg-${conversationId}`, conversationId }, journal, echoes, gateBudgetMs: 2000 });
    return null;
  } catch (err) {
    return err;
  }
}

test.skipIf(!Bun.which("tmux"))("a retry closes a started pane whose launch failed, so a fresh session replaces it", async () => {
  // The incident's pane: the launch script ran as a program and the shell refused it.
  const { session, dir } = await paneWithLaunch("failed", "touch $DIR/launch.sh; chmod 600 $DIR/launch.sh; clear; '$DIR/launch.sh'", (t) => t.includes("Permission denied"));
  try {
    const err = await deliverInto(session, dir, "conv-failed-launch");
    expect(err).not.toBeNull();
    expect(injectFoundNoAgent(err)).toBe(true);
    const entry = { tmuxSession: session, projectPath: dir, startedAt: Date.now() - 120_000, agentType: "claude" as const };
    expect(await settleStartedPaneFailure("conv-failed-launch", entry, err)).toBe("fall_through");
    expect(alive(session)).toBe(false);
  } finally {
    tmuxRun(["kill-session", "-t", session]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

// The reaper's rule for a kill that takes the whole session (wholeSessionKillBlock): a pane a person added, or a
// person attached, keeps it. The delivery still falls through, so its retries stop going back to the dead pane.
test.skipIf(!Bun.which("tmux"))("a dead started pane in a session someone split is left open, and the delivery still falls through", async () => {
  const { session, dir } = await paneWithLaunch("split", "touch $DIR/launch.sh; chmod 600 $DIR/launch.sh; clear; '$DIR/launch.sh'", (t) => t.includes("Permission denied"));
  try {
    const err = await deliverInto(session, dir, "conv-split");
    expect(injectFoundNoAgent(err)).toBe(true);
    tmuxRun(["split-window", "-d", "-t", `${session}:0`]);
    const entry = { tmuxSession: session, projectPath: dir, startedAt: Date.now() - 120_000, agentType: "claude" as const };
    expect(await settleStartedPaneFailure("conv-split", entry, err)).toBe("fall_through");
    expect(alive(session)).toBe(true);
  } finally {
    tmuxRun(["kill-session", "-t", session]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

test.skipIf(!Bun.which("tmux"))("a started pane whose agent is alive but has drawn nothing yet is left alone", async () => {
  // The runner may have another name or be absent from the pane's PATH.
  // Have the silent agent identify itself without painting a prompt.
  const agent = 'require("node:fs").writeFileSync("started", String(process.pid)); setInterval(() => {}, 1000)';
  const { session, dir } = await paneWithLaunch("slow", `exec ${shellQuote(process.execPath)} -e ${shellQuote(agent)}`, () => true);
  try {
    const started = path.join(dir, "started");
    await pollUntil(() => fs.existsSync(started) && !!fs.readFileSync(started, "utf8"), "the agent to start", { ms: 10_000 });
    expect(tmuxRun(["display-message", "-p", "-t", session, "#{pane_pid}"]).stdout?.trim()).toBe(fs.readFileSync(started, "utf8"));
    const err = await deliverInto(session, dir, "conv-slow-agent");
    expect(err).not.toBeNull();
    expect(injectFoundNoAgent(err)).toBe(false);
    const entry = { tmuxSession: session, projectPath: dir, startedAt: Date.now() - 120_000, agentType: "claude" as const };
    expect(await settleStartedPaneFailure("conv-slow-agent", entry, err)).toBe("retry_same_pane");
    expect(alive(session)).toBe(true);
  } finally {
    tmuxRun(["kill-session", "-t", session]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

test.skipIf(!Bun.which("tmux"))("a no-agent verdict on a pane whose foreground is not its shell closes nothing", async () => {
  const { session, dir } = await paneWithLaunch("busy", "sleep 600", () => true);
  try {
    await pollUntil(() => tmuxRun(["display-message", "-p", "-t", session, "#{pane_current_command}"]).stdout?.trim() === "sleep", "sleep to start", { ms: 10_000 });
    const err = new Error("SESSION_EXITED: no agent process in the pane");
    const entry = { tmuxSession: session, projectPath: dir, startedAt: Date.now() - 120_000, agentType: "claude" as const };
    expect(await settleStartedPaneFailure("conv-busy", entry, err)).toBe("fall_through");
    expect(alive(session)).toBe(true);
  } finally {
    tmuxRun(["kill-session", "-t", session]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

test.skipIf(!Bun.which("tmux"))("a started pane on Claude Code's first-run picker is closed and replaced, with nothing typed into it", async () => {
  const picker = new URL("./__fixtures__/claude-panes/theme-picker.txt", import.meta.url).pathname;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-picker-home-"));
  const real = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const agent = `process.stdin.setRawMode(true); process.stdin.on("data", (d) => require("node:fs").appendFileSync("typed", d)); process.stdout.write("\\x1b[2J\\x1b[H" + require("node:fs").readFileSync(${JSON.stringify(picker)}, "utf8").trimEnd().replaceAll("\\n", "\\r\\n"))`;
  const { session, dir } = await paneWithLaunch("picker", `exec ${shellQuote(process.execPath)} -e ${shellQuote(agent)}`, (t) => t.includes("enter to continue"));
  try {
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    const err = await deliverInto(session, dir, "conv-picker");
    expect(String((err as { wrappedMessage?: string }).wrappedMessage)).toContain("first-run setup on screen");
    expect(JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).hasCompletedOnboarding).toBe(true);
    const entry = { tmuxSession: session, projectPath: dir, startedAt: Date.now(), agentType: "claude" as const };
    // A pane someone split stays; with it gone the live picker is closed.
    tmuxRun(["split-window", "-d", "-t", `${session}:0`]);
    expect(await settleStartedPaneFailure("conv-picker", entry, err)).toBe("retry_same_pane");
    expect(alive(session)).toBe(true);
    tmuxRun(["kill-pane", "-t", `${session}:0.1`]);
    expect(await settleStartedPaneFailure("conv-picker", entry, err)).toBe("fall_through");
    expect(alive(session)).toBe(false);
    expect(fs.existsSync(path.join(dir, "typed"))).toBe(false);
  } finally {
    for (const [key, value] of Object.entries(real)) value === undefined ? delete process.env[key] : (process.env[key] = value);
    tmuxRun(["kill-session", "-t", session]);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
