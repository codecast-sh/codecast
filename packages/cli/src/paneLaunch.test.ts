import { agentLaunchLine } from "./tmuxPaste.js";
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { typedLaunchLine } from "./daemon.js";
import { LAUNCH_NOT_TAKEN, PANE_LAUNCH_TIMING, promptLine, sttyReadsKeys, typeLineIntoShell } from "./paneLaunch.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

// ct-105899: a launch typed into a fresh shell lost its first key to a startup
// prompt in the rc files (oh-my-zsh's update question), and `. '<script>'` ran
// as `'<script>'`: permission denied, and the agent never started.

type Tmux = (...args: string[]) => string;

// A private tmux server (its own socket, no config) whose one pane runs `shell`.
async function withPane(shell: string[], body: (tmux: Tmux, dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join("/tmp", "cc-launch-"));
  const tmux: Tmux = (...args) => execFileSync("tmux", ["-S", path.join(dir, "s"), "-f", "/dev/null", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    tmux("new-session", "-d", "-s", "launch", "-x", "220", "-y", "50", "-c", dir, ...shell);
    await body(tmux, dir);
  } finally {
    try { tmux("kill-server"); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// bash whose rc file takes a while, then asks a one-key question, as oh-my-zsh's update check does.
function askingShell(dir: string): string[] {
  const rc = path.join(dir, "rc");
  fs.writeFileSync(rc, "sleep 0.5\nread -r -n 1 -p '[oh-my-zsh] Would you like to update? [Y/n] ' answer\necho\nPS1='$ '\n");
  return ["bash", "--rcfile", rc, "--noprofile", "-i"];
}

// An agent-style launch line, long enough that the daemon types it as `. '<launch script>'`.
function agentLaunch(marker: string): string {
  return `env -u CLAUDECODE CODECAST_LAUNCH_TEST=1 sh -c 'printf launched > "$0"' ${marker} # ${"x".repeat(600)}`;
}

const launched = (marker: string) => () => fs.existsSync(marker) && fs.readFileSync(marker, "utf-8") === "launched";

describe("typing a launch into a fresh shell (real tmux)", () => {
  test.skipIf(!Bun.which("tmux"))("a launch through the daemon's launch path arrives whole past a startup prompt that reads one key", async () => {
    const dir = fs.mkdtempSync(path.join("/tmp", "cc-launch-rc-"));
    try {
      await withPane(askingShell(dir), async (tmux) => {
        const marker = path.join(dir, "marker");
        const typed = typedLaunchLine(agentLaunch(marker));
        expect(typed.startsWith(". ")).toBe(true);
        const sent: string[][] = [];
        await typeLineIntoShell("launch", typed, { tmux: async (args) => { sent.push(args); return tmux(...args); } });
        await pollUntil(launched(marker), "the launch to run", { ms: 10_000 });
        // The question took the first typing's first key; the line was cleared and typed again, and Enter pressed once.
        const keys = sent.filter((a) => a[0] === "send-keys").map((a) => a.slice(3).join(" "));
        expect(keys).toEqual([`-l ${agentLaunchLine(typed)}`, "C-e C-u", `-l ${agentLaunchLine(typed)}`, "Enter"]);
        expect(tmux("capture-pane", "-p", "-J", "-t", "launch")).not.toContain("Permission denied");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // What the daemon did before: type and press Enter at once. The startup
  // question takes the `.`, and the shell runs the launch script as a program.
  test.skipIf(!Bun.which("tmux"))("typed blind, the same launch loses its first key and never runs", async () => {
    const dir = fs.mkdtempSync(path.join("/tmp", "cc-launch-rc-"));
    let script = "";
    try {
      await withPane(askingShell(dir), async (tmux) => {
        const marker = path.join(dir, "marker");
        const typed = typedLaunchLine(agentLaunch(marker));
        script = typed.slice(3, -1);
        tmux("send-keys", "-t", "launch", "-l", typed);
        tmux("send-keys", "-t", "launch", "Enter");
        await pollUntil(() => tmux("capture-pane", "-p", "-J", "-t", "launch").includes("Permission denied"), "the shell to refuse the script", { ms: 10_000 });
        expect(launched(marker)()).toBe(false);
      });
    } finally {
      if (script) fs.rmSync(script, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test.skipIf(!Bun.which("tmux"))("the agent launch uses login functions and exports without alias expansion", async () => {
    await withPane(["bash", "--norc", "--noprofile", "-i"], async (tmux, dir) => {
      tmux("send-keys", "-t", "launch", "export KEPT=ok; helper(){ test x$KEPT = xok; }; alias helper=false", "Enter");
      const marker = path.join(dir, "marker");
      await typeLineIntoShell("launch", `helper && printf 'launched' > ${marker} || echo failed > ${marker}`, { tmux: async (args) => tmux(...args) });
      await pollUntil(() => fs.existsSync(marker), "the launch to run", { ms: 10_000 });
      expect(fs.readFileSync(marker, "utf8")).toBe("launched");
    });
  }, 60_000);

  // fish has no aliases to clear (its `alias` makes functions), so only the POSIX shells set one.
  for (const { shell, setup } of [
    { shell: ["bash", "--norc", "--noprofile", "-i"], setup: "alias sh=false eval=false" },
    { shell: ["zsh", "-f", "-i"], setup: "alias sh=false eval=false" },
    { shell: ["fish", "--no-config", "-i"], setup: null },
  ]) {
    test.skipIf(!Bun.which("tmux") || !Bun.which(shell[0]))(`${shell[0]} as the login shell runs the launch with its quoting intact`, async () => {
      await withPane(shell, async (tmux, dir) => {
        if (setup) tmux("send-keys", "-t", "launch", setup, "Enter");
        const marker = path.join(dir, "marker");
        await typeLineIntoShell("launch", String.raw`VALUE='it'\''s a '\\' and $HOME' sh -c 'printf %s "$VALUE" > "$0"' ${marker}`, { tmux: async (args) => tmux(...args) });
        await pollUntil(() => fs.existsSync(marker) && fs.readFileSync(marker, "utf8") === String.raw`it's a \ and $HOME`, "the launch to run", { ms: 10_000 });
        // The daemon scans what is below the launch's echo for a launch that died.
        expect(tmux("capture-pane", "-p", "-J", "-t", "launch")).not.toMatch(/(unknown command|command not found|not found:)/i);
      });
    }, 60_000);
  }

  // Holds where fish is not installed: it reads `\u` and `\e` as escapes, and `\'` inside single quotes as a quote.
  test("the launch line holds no backslash that fish reads differently", () => {
    expect(agentLaunchLine(String.raw`run 'it'\''s'`)).toBe(String.raw`'command' -v unalias >/dev/null 2>&1 && 'unalias' -a; 'eval' 'run '\''it'\'''\\''\'''\''s'\'''`);
  });

  test.skipIf(!Bun.which("tmux"))("a shell with no startup prompt takes the launch on the first try", async () => {
    await withPane(["bash", "--norc", "--noprofile", "-i"], async (tmux, dir) => {
      const marker = path.join(dir, "marker");
      const sent: string[][] = [];
      await typeLineIntoShell("launch", `sh -c 'printf launched > "$0"' ${marker}`, { tmux: async (args) => { sent.push(args); return tmux(...args); } });
      await pollUntil(launched(marker), "the launch to run", { ms: 10_000 });
      expect(sent.filter((a) => a[0] === "send-keys").map((a) => a.slice(3))).toEqual([["-l", agentLaunchLine(`sh -c 'printf launched > "$0"' ${marker}`)], ["Enter"]]);
    });
  }, 60_000);

  test.skipIf(!Bun.which("tmux"))("a shell that never shows the line is given up, with Enter never pressed", async () => {
    // A startup question that reads a whole line with echo off (a passphrase prompt) never lets the line show.
    const dir = fs.mkdtempSync(path.join("/tmp", "cc-launch-rc-"));
    try {
      const rc = path.join(dir, "rc");
      fs.writeFileSync(rc, "read -r -s -p 'Passphrase: ' secret\necho \"got:$secret\" > " + path.join(dir, "got") + "\n");
      await withPane(["bash", "--rcfile", rc, "--noprofile", "-i"], async (tmux) => {
        const sent: string[][] = [];
        const fast = { ...PANE_LAUNCH_TIMING, readyMs: 1_500, typedMs: 1_500 };
        await expect(typeLineIntoShell("launch", "echo hi", { tmux: async (args) => { sent.push(args); return tmux(...args); } }, fast)).rejects.toThrow(LAUNCH_NOT_TAKEN);
        expect(sent.some((a) => a[0] === "send-keys" && a.includes("Enter"))).toBe(false);
        expect(fs.existsSync(path.join(dir, "got"))).toBe(false);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("reading the pane", () => {
  test("stty says whether a program reads keys one by one", () => {
    expect(sttyReadsKeys("speed 38400 baud; line = 0;\n-ignbrk brkint\nisig -icanon iexten -echo echoe")).toBe(true);
    expect(sttyReadsKeys("lflags: icanon isig iexten echo echoe -echok")).toBe(false);
    expect(sttyReadsKeys("")).toBe(null);
  });

  test("the prompt line is the last line with text on it", () => {
    expect(promptLine("[oh-my-zsh] update? [Y/n]\n$  '/x.sh'\n\n\n")).toBe("$  '/x.sh'");
    expect(promptLine("\n\n")).toBe("");
  });
});
