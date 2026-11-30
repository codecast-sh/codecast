import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { enumerateAgentHomeDirs, enumerateProjectRoots } from "./projectRoots";

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "projectRoots-"));
}

describe("enumerateAgentHomeDirs", () => {
  test("reports existing agent dirs, skips missing ones", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".claude"));
    fs.mkdirSync(path.join(home, ".codex"));
    expect(enumerateAgentHomeDirs(home).sort()).toEqual(
      [path.join(home, ".claude"), path.join(home, ".codex")].map((p) => fs.realpathSync(p)).sort(),
    );
  });

  test("resolves symlinks to their target and dedupes", () => {
    const home = tmpHome();
    const target = path.join(home, "dotfiles", "claude");
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, path.join(home, ".claude"));
    fs.symlinkSync(target, path.join(home, ".codex"));
    expect(enumerateAgentHomeDirs(home)).toEqual([fs.realpathSync(target)]);
  });

  test("agent dirs stay out of the project-root scan (vault registry shares it)", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".claude"));
    fs.mkdirSync(path.join(home, "code", "app"), { recursive: true });
    expect(enumerateProjectRoots(home)).toEqual([path.join(home, "code", "app")]);
  });
});

// A rented Mac kept its repos in ~/git and reported no projects, so every new
// session on it started in the home folder (2026-11-18).
describe("repos kept in ~/git", () => {
  test("are projects, in both the sync and the async scan", async () => {
    const { enumerateLocalRootsAsync } = await import("./projectRoots");
    const home = tmpHome();
    fs.mkdirSync(path.join(home, "git", "littlebird"), { recursive: true });
    const want = path.join(home, "git", "littlebird");
    expect(enumerateProjectRoots(home)).toContain(want);
    expect(await enumerateLocalRootsAsync(home)).toContain(want);
  });
});

// Jamie kept her repo under ~/Desktop, reported no project, and every new
// session opened in ~/.claude (2026-11-28).
describe("folders sessions ran in", () => {
  async function scan(home: string, sessions: Array<{ cwd: string; daysAgo?: number }>) {
    const { enumerateLocalRootsAsync } = await import("./projectRoots");
    sessions.forEach(({ cwd, daysAgo = 0 }, i) => {
      const dir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-") + i);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `s${i}.jsonl`), JSON.stringify({ type: "user", cwd }) + "\n");
      const at = new Date(Date.now() - daysAgo * 86_400_000);
      fs.utimesSync(dir, at, at);
    });
    return enumerateLocalRootsAsync(home);
  }

  test("a repo outside the usual parents counts, its worktrees folded to it", async () => {
    const home = tmpHome();
    const repo = path.join(home, "Desktop", "Desktop Nov 12", "legislative-red-team");
    const wave = path.join(repo, ".claude", "worktrees", "wave-1");
    const nested = path.join(wave, ".codecast", "worktrees", "change-1");
    fs.mkdirSync(nested, { recursive: true });
    const roots = await scan(home, [{ cwd: wave }, { cwd: nested }]);
    expect(roots).toContain(repo);
    expect(roots.filter((r) => r.startsWith(repo))).toEqual([repo]);
  });

  test("skips stale, missing and non-project folders", async () => {
    const home = tmpHome();
    const stale = path.join(home, "Desktop", "old");
    const secrets = path.join(home, ".ssh");
    const appData = path.join(home, "Library", "Application Support", "Claude", "scratch");
    for (const d of [stale, secrets, appData]) fs.mkdirSync(d, { recursive: true });
    const roots = await scan(home, [
      { cwd: stale, daysAgo: 40 },
      { cwd: path.join(home, "Desktop", "deleted") },
      { cwd: home },
      { cwd: secrets },
      { cwd: appData },
    ]);
    expect(roots).toEqual([fs.realpathSync(path.join(home, ".claude"))]);
  });
});
