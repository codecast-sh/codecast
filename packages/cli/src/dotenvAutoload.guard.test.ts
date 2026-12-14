import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

  test("cast's own self-spawn under bun passes --no-env-file (dp-5502)", () => {
    expect(read("packages/cli/src/castInvocation.ts")).toMatch(/prefixArgs: \[\.\.\.noEnvFileArgs\(argv\[0\]\), entry\]/);
  });

  test("the daemon start and the bridge host's fallback spawn from source pass it too", () => {
    const index = read("packages/cli/src/index.ts");
    for (const entry of ["daemonTsPath", "daemonJsPath"]) {
      const spawns = index.match(new RegExp(`spawn\\(process\\.execPath, \\[[^\\]]*${entry}\\]`, "g")) ?? [];
      expect({ entry, spawns: spawns.length > 0, all: spawns.every((s) => s.includes("...noEnvFileArgs()")) }).toEqual({ entry, spawns: true, all: true });
    }
    expect(read("packages/cli/src/browser/bridge/host.ts")).toMatch(/\[\.\.\.noEnvFileArgs\(\), process\.argv\[1\], "browser", "bridge-host"\]/);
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
