import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CLAUDE_VERSIONED_BINARY_RE, agentMissingError, binaryInLoginShell, claudeMissingError, resolveClaudeInstall, stableClaudeBinary } from "./stableClaudeBinary.js";

function rig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stable-claude-"));
  const versions = path.join(root, "share", "claude", "versions");
  fs.mkdirSync(versions, { recursive: true });
  const release = (v: string, body = `release ${v}`) => {
    const p = path.join(versions, v);
    fs.writeFileSync(p, body);
    fs.chmodSync(p, 0o755);
    return p;
  };
  const dir = path.join(root, ".codecast", "bin");
  return { root, release, dir };
}

describe("stableClaudeBinary", () => {
  test("recognises the native installer's versioned path", () => {
    expect(CLAUDE_VERSIONED_BINARY_RE.test("/Users/u/.local/share/claude/versions/2.1.241")).toBe(true);
    expect(CLAUDE_VERSIONED_BINARY_RE.test("/opt/homebrew/bin/claude")).toBe(false);
    expect(CLAUDE_VERSIONED_BINARY_RE.test("/Users/u/.local/share/claude/versions/2.1.241/bin")).toBe(false);
  });

  test("resolveClaudeInstall follows the install symlink and skips missing candidates", () => {
    const { root, release } = rig();
    const source = release("2.1.241");
    const link = path.join(root, "bin", "claude");
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(source, link);
    const notOnPath = () => null;
    expect(resolveClaudeInstall([path.join(root, "nope", "claude"), link], notOnPath)).toBe(fs.realpathSync(source));
    expect(resolveClaudeInstall([path.join(root, "nope", "claude")], notOnPath)).toBeNull();
    expect(resolveClaudeInstall([], () => link)).toBe(fs.realpathSync(source));
  });

  test("does nothing off macOS or for an install whose path is already stable", () => {
    const { release, dir } = rig();
    const source = release("2.1.241");
    expect(stableClaudeBinary({ platform: "linux", resolveClaude: () => source, dir })).toBeNull();
    expect(stableClaudeBinary({ platform: "darwin", resolveClaude: () => "/opt/homebrew/bin/claude", dir })).toBeNull();
    expect(stableClaudeBinary({ platform: "darwin", resolveClaude: () => null, dir })).toBeNull();
    expect(fs.existsSync(dir)).toBe(false);
  });

  test("copies the release to the fixed path once and reuses it", () => {
    const { release, dir } = rig();
    const source = release("2.1.241");
    const copy = stableClaudeBinary({ platform: "darwin", resolveClaude: () => source, dir });
    expect(copy).toBe(path.join(dir, "claude"));
    expect(fs.readFileSync(copy!, "utf-8")).toBe("release 2.1.241");
    expect(fs.statSync(copy!).mode & 0o111).toBe(0o111);
    const ino = fs.statSync(copy!).ino;
    expect(stableClaudeBinary({ platform: "darwin", resolveClaude: () => source, dir })).toBe(copy);
    expect(fs.statSync(copy!).ino).toBe(ino);
  });

  test("refreshes the copy when the installer moves to a new release", () => {
    const { release, dir } = rig();
    const old = release("2.1.240");
    const copy = stableClaudeBinary({ platform: "darwin", resolveClaude: () => old, dir })!;
    const ino = fs.statSync(copy).ino;
    const next = release("2.1.241");
    expect(stableClaudeBinary({ platform: "darwin", resolveClaude: () => next, dir })).toBe(copy);
    expect(fs.readFileSync(copy, "utf-8")).toBe("release 2.1.241");
    expect(fs.statSync(copy).ino).not.toBe(ino);
  });

  test("refreshes a truncated copy even when the stamp matches", () => {
    const { release, dir } = rig();
    const source = release("2.1.241", "a long enough release body");
    const copy = stableClaudeBinary({ platform: "darwin", resolveClaude: () => source, dir })!;
    fs.writeFileSync(copy, "short");
    expect(stableClaudeBinary({ platform: "darwin", resolveClaude: () => source, dir })).toBe(copy);
    expect(fs.readFileSync(copy, "utf-8")).toBe("a long enough release body");
  });

  test("falls back to the installer's path (null) and warns when the copy fails", () => {
    const { release, dir } = rig();
    const source = release("2.1.241");
    fs.rmSync(source);
    const warnings: string[] = [];
    expect(stableClaudeBinary({ platform: "darwin", resolveClaude: () => source, dir, warn: (m) => warnings.push(m) })).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(source);
  });
});

describe("claudeMissingError", () => {
  test("names the machine and how to install when neither the lookup nor the login shell finds claude", async () => {
    const msg = await claudeMissingError(() => null, async () => false, "Armens-MacBook-Air");
    expect(msg).toContain("Claude Code is not installed on Armens-MacBook-Air");
    expect(msg).toContain("https://claude.ai/install.sh");
  });

  test("null when an install resolves, without asking the shell", async () => {
    let asked = false;
    expect(await claudeMissingError(() => "/Users/x/.local/share/claude/versions/2.1.0", async () => { asked = true; return false; }, "h")).toBeNull();
    expect(asked).toBe(false);
  });

  // nvm/volta/mise installs and the ~/.claude/local alias resolve only in the login shell the pane launches from.
  test("null when only the login shell finds claude, or when the shell gives no answer", async () => {
    expect(await claudeMissingError(() => null, async () => true, "h")).toBeNull();
    expect(await claudeMissingError(() => null, async () => null, "h")).toBeNull();
  });
});

describe("agentMissingError", () => {
  const agy = { binary: "agy", displayName: "Antigravity" };

  test("names the agent, its binary and the machine when neither the PATH nor the login shell finds it", async () => {
    const msg = await agentMissingError(agy, () => null, async () => false, "MacBook-Pro-2");
    expect(msg).toContain("Antigravity (agy) is not installed on MacBook-Pro-2");
  });

  test("null when the PATH or the login shell finds it, or the shell gives no answer", async () => {
    expect(await agentMissingError(agy, () => "/x/agy", async () => false, "h")).toBeNull();
    expect(await agentMissingError(agy, () => null, async () => true, "h")).toBeNull();
    expect(await agentMissingError(agy, () => null, async () => null, "h")).toBeNull();
  });
});

describe("binaryInLoginShell", () => {
  test("finds a claude that only a login shell alias defines", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-shell-"));
    const bin = path.join(home, ".claude/local/claude");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(home, ".bashrc"), `alias claude=${bin}\n`);
    fs.writeFileSync(path.join(home, ".bash_profile"), ". ~/.bashrc\n");
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(await binaryInLoginShell("claude", "/bin/bash", "/usr/bin:/bin")).toBe(true);
      fs.writeFileSync(path.join(home, ".bashrc"), "");
      expect(await binaryInLoginShell("claude", "/bin/bash", "/usr/bin:/bin")).toBe(false);
    } finally {
      process.env.HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
