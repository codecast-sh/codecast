import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDirTarget, fenceAdmits, fenceTargetOf, isTrackedLineProfile, realTargetOf } from "./configFence";

function world() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fence-")));
  const home = path.join(base, "home");
  const repo = path.join(base, "src", "repo");
  const other = path.join(base, "src", "other");
  for (const d of [path.join(home, ".claude"), path.join(repo, ".codecast"), path.join(repo, "sub", ".codecast"), path.join(other, ".codecast")]) fs.mkdirSync(d, { recursive: true });
  return { base, home, repo, other, roots: [repo] };
}

const admits = (w: ReturnType<typeof world>, p: string, kind?: "config" | "line_profile" | "read") => {
  const real = fenceTargetOf(p);
  return !!real && fenceAdmits(real, { home: w.home, roots: w.roots, kind });
};

describe("line profile", () => {
  test("a tracked root's .codecast/line.toml is admitted for line_profile and read, never for config_write", () => {
    const w = world();
    expect(admits(w, path.join(w.repo, ".codecast/line.toml"), "line_profile")).toBe(true);
    expect(admits(w, path.join(w.repo, ".codecast/line.toml"), "read")).toBe(true);
    // config_write skips the loader, the base check and the republish: line_profile_edit is the one writer.
    expect(admits(w, path.join(w.repo, ".codecast/line.toml"))).toBe(false);
    expect(admits(w, path.join(w.repo, ".codecast/line.toml"), "config")).toBe(false);
    // A package's own profile inside the tracked checkout (findLineProfile walks up to it).
    expect(admits(w, path.join(w.repo, "sub/.codecast/line.toml"), "line_profile")).toBe(true);
  });

  test("an untracked repo's profile is refused", () => {
    const w = world();
    expect(admits(w, path.join(w.other, ".codecast/line.toml"), "line_profile")).toBe(false);
  });

  test("line_profile admits nothing but the profile", () => {
    const w = world();
    expect(admits(w, path.join(w.repo, "CLAUDE.md"), "line_profile")).toBe(false);
    expect(admits(w, path.join(w.home, ".claude/settings.json"), "line_profile")).toBe(false);
    expect(admits(w, path.join(w.repo, ".codecast/workspace.toml"), "line_profile")).toBe(false);
    expect(admits(w, path.join(w.repo, ".codecast/line.toml.bak"), "line_profile")).toBe(false);
    expect(admits(w, path.join(w.repo, "notline.toml"), "line_profile")).toBe(false);
  });

  test("a symlinked .codecast pointing outside the root is refused", () => {
    const w = world();
    const evil = path.join(w.base, "evil");
    fs.mkdirSync(path.join(evil), { recursive: true });
    fs.rmSync(path.join(w.repo, "sub", ".codecast"), { recursive: true });
    fs.symlinkSync(path.join(w.other, ".codecast"), path.join(w.repo, "sub", ".codecast"));
    expect(admits(w, path.join(w.repo, "sub/.codecast/line.toml"), "line_profile")).toBe(false);
  });

  test("a tracked line.toml that is a symlink to a file outside the root is refused for every kind", () => {
    const w = world();
    const outside = path.join(w.base, "outside.toml");
    fs.writeFileSync(outside, "# not the repo's\n");
    fs.symlinkSync(outside, path.join(w.repo, ".codecast/line.toml"));
    for (const kind of ["config", "line_profile", "read"] as const) expect(admits(w, path.join(w.repo, ".codecast/line.toml"), kind)).toBe(false);
  });

  test("read admits an agent config basename outside tracked roots; config_write does not", () => {
    const w = world();
    expect(admits(w, path.join(w.other, "CLAUDE.md"), "read")).toBe(true);
    expect(admits(w, path.join(w.other, "CLAUDE.md"), "config")).toBe(false);
    expect(admits(w, path.join(w.other, "secrets.env"), "read")).toBe(false);
  });

  test("a ../ walk out of the root is resolved before the check", () => {
    const w = world();
    expect(admits(w, path.join(w.repo, "..", "other", ".codecast/line.toml"), "line_profile")).toBe(false);
  });

  test("a .codecast directory that does not exist yet still resolves (file creation)", () => {
    const w = world();
    const fresh = path.join(w.base, "src", "fresh");
    fs.mkdirSync(fresh);
    expect(admits({ ...w, roots: [fresh] }, path.join(fresh, ".codecast/line.toml"), "line_profile")).toBe(true);
  });

  test("a symlinked root matches its own files", () => {
    const w = world();
    const link = path.join(w.base, "repo-link");
    fs.symlinkSync(w.repo, link);
    expect(isTrackedLineProfile(realTargetOf(path.join(link, ".codecast/line.toml"))!, [link])).toBe(true);
  });
});

describe("config files keep their old rules", () => {
  test("own ~/.claude subtree and tracked-project agent config basenames", () => {
    const w = world();
    expect(admits(w, path.join(w.home, ".claude/settings.json"))).toBe(true);
    expect(admits(w, path.join(w.home, ".claude/agents/x.md"))).toBe(true);
    expect(admits(w, path.join(w.repo, "CLAUDE.md"))).toBe(true);
    expect(admits(w, path.join(w.repo, ".mcp.json"))).toBe(true);
  });

  test("anything else is refused", () => {
    const w = world();
    expect(admits(w, path.join(w.repo, "package.json"))).toBe(false);
    expect(admits(w, path.join(w.other, "CLAUDE.md"))).toBe(false);
    expect(admits(w, path.join(w.base, "someone", ".claude", "settings.json"))).toBe(false);
  });
});

test("a line profile that is itself a symlink is judged by what it names", () => {
  const w = world();
  const outside = path.join(w.base, "outside.toml");
  fs.writeFileSync(outside, "[line]\n");
  fs.symlinkSync(outside, path.join(w.repo, ".codecast/line.toml"));
  expect(fenceAdmits(realTargetOf(path.join(w.repo, ".codecast/line.toml"), { followFile: true })!, { home: w.home, roots: w.roots, kind: "line_profile" })).toBe(false);
  // Without followFile the config rule keeps a dotfiles-linked settings.json writable by its own name.
  const dot = path.join(w.base, "dotfiles-settings.json");
  fs.writeFileSync(dot, "{}");
  fs.symlinkSync(dot, path.join(w.home, ".claude/settings.json"));
  expect(admits(w, path.join(w.home, ".claude/settings.json"))).toBe(true);
});

describe("config_create and config_delete reach only the per-file directories", () => {
  test("a directory or a file inside it, never anywhere else in home, and never through a symlink out", () => {
    const w = world();
    const agents = path.join(w.home, ".claude/agents");
    fs.mkdirSync(agents, { recursive: true });
    expect(configDirTarget("~/.claude/agents", w.home)).toBe(fs.realpathSync(agents));
    expect(configDirTarget(path.join(agents, "x.md"), w.home, { inside: true })).toBe(path.join(fs.realpathSync(agents), "x.md"));
    // A delete names a file, not the directory itself.
    expect(configDirTarget(agents, w.home, { inside: true })).toBeNull();
    expect(configDirTarget(path.join(w.home, ".claude/settings.json"), w.home, { inside: true })).toBeNull();
    expect(configDirTarget(path.join(agents, "../../.ssh/id"), w.home, { inside: true })).toBeNull();
    const out = path.join(w.base, "elsewhere");
    fs.mkdirSync(out);
    fs.symlinkSync(out, path.join(agents, "link"));
    expect(configDirTarget(path.join(agents, "link/x.md"), w.home, { inside: true })).toBeNull();
  });
});

// Root reads every folder, so the unreadable link resolves for it.
test.skipIf(process.getuid?.() === 0)("a link that exists but does not resolve is refused, and a folder not there yet is not", () => {
  const w = world();
  const agents = path.join(w.home, ".claude/agents");
  const outside = path.join(w.base, "outside");
  fs.mkdirSync(agents);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(agents, "link"));
  fs.symlinkSync(path.join(w.base, "gone"), path.join(agents, "dangling"));
  fs.mkdirSync(path.join(outside, "sub"));
  try {
    fs.chmodSync(outside, 0o300);
    // Linux resolves a folder without reading it, so there the link leads outside, which the fence refuses as well.
    expect(admits(w, path.join(agents, "link/evil.md"))).toBe(false);
    expect(configDirTarget(path.join(agents, "link/evil.md"), w.home, { inside: true })).toBeNull();
    fs.chmodSync(outside, 0o000);
    expect(fenceTargetOf(path.join(agents, "link/sub/evil.md"))).toBeNull();
    expect(fenceTargetOf(path.join(agents, "dangling/evil.md"))).toBeNull();
    expect(admits(w, path.join(agents, "new/deep/fine.md"))).toBe(true);
  } finally {
    fs.chmodSync(outside, 0o700);
    fs.rmSync(w.base, { recursive: true, force: true });
  }
});
