import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Bun loads the .env of the directory a process starts in into process.env:
// `bun file.ts` does unless given --no-env-file, and a `bun build --compile`
// binary does unless built with --no-compile-autoload-dotenv. cast runs in
// people's repos, and every gh, git and agent it spawns inherits process.env,
// so a repo's .env reached them: a stale GITHUB_TOKEN in one made gh answer
// 401 inside a flow's merge step (ct-102613), and an ANTHROPIC_API_KEY billed
// agent sessions (disclaim.ts). Each place that builds or launches cast turns
// the autoload off.

const repo = join(import.meta.dir, "../../..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8");

describe("cast never loads the .env of the directory it runs in", () => {
  test("every compiled build turns the autoload off", () => {
    for (const rel of ["packages/cli/scripts/build-binaries.sh", ".github/workflows/finalize-cli-release.yml"]) {
      const text = read(rel);
      const compiles = text.split("\n").filter((l) => /--compile\b/.test(l) && !/^\s*#/.test(l)).length;
      const off = (text.match(/--no-compile-autoload-dotenv/g) ?? []).length;
      expect({ rel, compiles: compiles > 0, off: off >= compiles }).toEqual({ rel, compiles: true, off: true });
    }
  });

  test("every self-spawn of cast from source goes through noEnvFileArgs or resolveCastInvocation (dp-5502)", () => {
    // A file that spawns its own runtime (process.execPath), or builds the from-source entry of cast to spawn, must
    // take bun's flag from the one helper. Test files and test-helpers spawn throwaway scripts, not cast.
    const exempt: Record<string, string> = {
      // The daemon's self-replacement copies process.argv (dropping bun's flag) in the daemon's own cwd. Every start
      // puts that cwd at the filesystem root, where no project .env lives: launchd does, and index.ts's other starts
      // do through daemonSpawnOptions (checked below).
      "daemon.ts": "respawns run in the root folder every daemon start uses",
      // Shipped to a remote host as one self-contained function (it may import nothing), and its `exec` child runs that
      // runner script on the host, never cast's entry in a project's folder.
      "run/hostRunner.ts": "self-contained remote runner",
    };
    const src = join(repo, "packages/cli/src");
    const spawnsSelf = /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\(process\.execPath\b|argv: \[process\.execPath\b/;
    const buildsSourceEntry = /startsWith\("\/\$bunfs\/"\)/;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) { if (!["test-helpers", "__tests__", "node_modules"].includes(ent.name)) walk(full); continue; }
        if (!ent.name.endsWith(".ts") || /\.test\.ts$|\.d\.ts$/.test(ent.name)) continue;
        const rel = relative(src, full);
        if (rel === "castInvocation.ts" || rel in exempt) continue;
        const text = readFileSync(full, "utf8");
        if (!spawnsSelf.test(text) && !buildsSourceEntry.test(text)) continue;
        if (!/\b(?:noEnvFileArgs|resolveCastInvocation)\(/.test(text)) offenders.push(rel);
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });

  test("a daemon started outside launchd runs from the filesystem root, so its own respawns find no project .env", () => {
    const index = read("packages/cli/src/index.ts");
    const starts = index.match(/spawn\(process\.execPath, \[[^\]]*(?:daemonTsPath|daemonJsPath|"_daemon")\][^)]*\)/g) ?? [];
    expect(starts.length).toBeGreaterThanOrEqual(6);
    expect(starts.filter((s) => !s.includes("daemonSpawnOptions()"))).toEqual([]);
    expect(index).toMatch(/function daemonSpawnOptions\(\)[\s\S]{0,200}cwd: path\.parse\(process\.execPath\)\.root/);
  });

  test("every launcher that runs cast through bun passes --no-env-file", () => {
    const launchers: Array<[string, RegExp]> = [
      ["packages/cli/scripts/codecast-local", /exec bun [^\n]*main\.ts/],
      ["packages/cli/src/hosts/updateMac.ts", /exec bun [^\n]*main\.js/],
      ["packages/cli/src/browser/sharedHost.ts", /exec "\$HOME\/\.bun\/bin\/bun" [^\n]*index\.js/],
    ];
    for (const [rel, pattern] of launchers) {
      const line = read(rel).match(pattern)?.[0];
      expect({ rel, line: line?.includes("--no-env-file") }).toEqual({ rel, line: true });
    }
  });
});
