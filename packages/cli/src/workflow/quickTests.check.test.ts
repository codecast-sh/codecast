// quickCheck (`cast ci judge`): the quick tests on a change before it waits for a CI machine. Real git, real bun.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultExec } from "../lineMerge";
import { quickCheck } from "./quickTests";

const repo = realpathSync(mkdtempSync(join(tmpdir(), "quick-check-")));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
const commit = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
  git("add", "-A");
  git("commit", "-qm", "c");
  return git("rev-parse", "HEAD");
};

test("a change over a limit is red with its brief, one main fails too is not, and the caller's tree stays as it was", async () => {
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, ".codecast"));
  const main = commit({
    "size.txt": "1", "old.txt": "9",
    "size.test.ts": `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("size", () => expect(Number(readFileSync("size.txt", "utf8"))).toBeLessThan(5));\n`,
    "old.test.ts": `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("old", () => expect(Number(readFileSync("old.txt", "utf8"))).toBeLessThan(5));\n`,
    ".codecast/quick-tests.toml": `[[test]]\nname = "size"\nrun = "bun test ./size.test.ts"\n[[test]]\nname = "old"\nrun = "bun test ./old.test.ts"\n`,
  });
  git("checkout", "-q", "-b", "change");
  const fine = commit({ "size.txt": "2" });
  const over = commit({ "size.txt": "7" });
  writeFileSync(join(repo, "size.txt"), "being edited");

  const ask = (sha: string) => quickCheck({ exec: defaultExec, at: repo, onto: main, sha, log: () => {} });
  expect(await ask(fine)).toBeNull();
  const red = await ask(over);
  expect(red?.tests).toContain("size");
  expect(red?.tests).not.toContain("old");
  expect(red?.brief(over)).toContain("bun test ./size.test.ts");

  expect(git("branch", "--show-current")).toBe("change");
  expect(git("status", "--porcelain")).toContain("size.txt");
  expect(git("worktree", "list").split("\n")).toHaveLength(1);
}, 60_000);
