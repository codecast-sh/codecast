import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createWorktreeLegacy } from "./worktreeLegacy.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worktree-copy-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("a setup folder is copied under the name it has, whatever characters are in it", async () => {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "start");
  const name = 'a$(printf b)`printf c`"d';
  fs.mkdirSync(path.join(repo, name));
  fs.writeFileSync(path.join(repo, name, "f"), "x");
  fs.writeFileSync(path.join(repo, ".wt-setup-files"), `${name}\n`);
  const made = await createWorktreeLegacy(repo, "w", () => {});
  if ("error" in made) throw new Error(made.error);
  expect(fs.readFileSync(path.join(made.worktreePath, name, "f"), "utf8")).toBe("x");
}, 30_000);
