// Every place that reads a copy list or makes a worktree must leave [setup.starter] paths out and write starters
// through starter.ts. This guard counts those places in the source: a new one fails here until someone has checked it
// against the rules in starter.ts and added it below.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const PATTERNS: Record<string, RegExp> = {
  "setup.copy": /setup\.copy\b/g,
  parseManifest: /\bparseManifest\(/g,
  detectProject: /\bdetectProject\(/g,
  ".wt-setup-files": /\.wt-setup-files/g,
  readManifestFile: /\breadManifestFile\(/g,
  "file copies past copyFiles": /\b(?:copyNew|copySetupEntry)\(/g,
  "worktree add": /\bworktree["'`]?\s*,?\s*["'`]?add\b|\baddWorktree\(/g,
};

/** Each use allowed today, per file, as a count. */
const ALLOWED: Record<string, Record<string, number>> = {
  "worktree add": {
    "agentReviewsHost.ts": 1,
    "cloud/liveSync.ts": 1,
    "envCommand.ts": 1,
    "migrate/io.ts": 2,
    "run/runnerSlots.ts": 5,
    "workflow/prStation.ts": 1,
    "workflow/quickTests.ts": 1,
    "workflow/republishLanded.ts": 1,
    "workspace/lifecycle.ts": 6,
    "workspace/worktreeAdd.ts": 3,
    "worktreeArchive.ts": 1,
    "worktreeLegacy.ts": 2,
  },
  "parseManifest": {
    "browser/policy.ts": 1,
    "cloud/hostSetup.ts": 1,
    "cloud/syncScope.ts": 1,
    "dataSync/declarations.ts": 1,
    "land/shipCheckout.ts": 1,
    "lineDeploy.ts": 1,
    "repoNeed.ts": 1,
    "run/client.ts": 1,
    "secrets/projectMap.ts": 1,
    "workflow/landCopies.ts": 1,
    "workspace/copyFiles.ts": 1,
    "workspace/manifest.ts": 1,
    "workspace/resolver.ts": 1,
    "workspace/share.ts": 1,
    "workspace/starter.ts": 1,
    "workspace/verify.ts": 1,
  },
  "readManifestFile": {
    "workspace/copyFiles.ts": 1,
    "workspace/manifest.ts": 1,
    "workspace/repairCopyList.ts": 1,
    "workspace/starter.ts": 1,
    "worktreeLegacy.ts": 1,
  },
  "file copies past copyFiles": {
    "cloud/liveSync.ts": 1,
    "workflow/landCopies.ts": 1,
    "workspace/copy.ts": 3,
    "workspace/leftOut.ts": 1,
    "worktreeLegacy.ts": 1,
  },
  "setup.copy": {
    "deployAtCommit.ts": 2,
    "run/client.ts": 1,
    "workflow/landCopies.ts": 2,
    "workspace/cli.ts": 1,
    "workspace/copy.ts": 2,
    "workspace/copyFiles.ts": 4,
    "workspace/manifest.ts": 1,
    "workspace/repairCopyList.ts": 1,
    "workspace/resolver.ts": 6,
    "workspace/starter.ts": 1,
    "worktreeLegacy.ts": 1,
  },
  "detectProject": {
    "run/client.ts": 1,
    "workflow/landCopies.ts": 1,
    "workspace/cli.ts": 1,
    "workspace/copyFiles.ts": 1,
    "workspace/detect.ts": 1,
    "workspace/resolver.ts": 2,
  },
  ".wt-setup-files": {
    "cloud/transfer.ts": 2,
    "workflow/landCopies.ts": 1,
    "workspace/copyFiles.ts": 1,
    "workspace/detect.ts": 1,
    "worktreeLegacy.ts": 1,
  },
};

/** Source without comment lines or trailing comments: a comment naming `git worktree add` is no use of it. */
const code = (text: string) => text.split("\n")
  .filter((l) => { const t = l.trim(); return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*"); })
  .map((l) => l.replace(/\s\/\/ .*$/, ""))
  .join("\n");

function uses(): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "test-helpers") walk(abs);
        continue;
      }
      if (!/\.tsx?$/.test(e.name) || /\.(test|testkit)\.tsx?$/.test(e.name)) continue;
      const text = code(fs.readFileSync(abs, "utf-8"));
      for (const [name, re] of Object.entries(PATTERNS)) {
        const n = (text.match(re) ?? []).length;
        if (n) (out[name] ??= {})[path.relative(SRC, abs).split(path.sep).join("/")] = n;
      }
    }
  };
  walk(SRC);
  return out;
}

test("copy lists and worktree adds appear only where starter paths are handled", () => {
  const found = uses();
  if (process.env.STARTER_GUARD_PRINT) console.log(JSON.stringify(found, null, 2));
  for (const name of Object.keys(PATTERNS)) {
    for (const [file, n] of Object.entries(found[name] ?? {})) {
      expect({ pattern: name, file, uses: n }).toEqual({ pattern: name, file, uses: Math.min(n, ALLOWED[name]?.[file] ?? 0) });
    }
  }
});
