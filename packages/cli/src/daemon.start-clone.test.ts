// A start on a machine without the repo clones it with the machine's own git
// credentials (2026-11-18: a rented Mac had none of the person's checkouts).
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { cloneCheckout, ensureReparentedCheckoutForTests, setSyncServiceForTests } from "./daemon.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { cloneDestination } from "./resumePlacement.js";

function bareRepo(root: string): string {
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  const git = (...a: string[]) => execFileSync("git", ["-C", work, ...a], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(work, "backend"));
  fs.writeFileSync(path.join(work, "backend", "app.ts"), "export {};\n");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  const bare = path.join(root, "remote.git");
  execFileSync("git", ["clone", "-q", "--bare", work, bare], { stdio: "ignore" });
  return bare;
}

test("the repo is cloned to the same place under this home, and the session's subfolder is there", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-clone-"));
  try {
    const remote = bareRepo(root);
    const home = path.join(root, "Users", "rentamac");
    fs.mkdirSync(home, { recursive: true });
    const dest = cloneDestination("/Users/dana/git/meadowlark/backend", { git_root: "/Users/dana/git/meadowlark", git_remote_url: remote }, home)!;
    expect(dest).toEqual({ root: path.join(home, "git", "meadowlark"), cwd: path.join(home, "git", "meadowlark", "backend") });
    expect(await cloneCheckout(remote, dest.root, "[TEST]")).toBe(true);
    expect(fs.existsSync(path.join(dest.cwd, "app.ts"))).toBe(true);
    // Never cloned over a folder that holds files, and a failed clone leaves nothing behind.
    expect(await cloneCheckout(remote, dest.root, "[TEST]")).toBe(false);
    const missing = path.join(home, "git", "nope");
    expect(await cloneCheckout(path.join(root, "absent.git"), missing, "[TEST]")).toBe(false);
    expect(fs.existsSync(missing)).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a GitHub remote the App answers for is cloned from the address the chooser gives, not the ssh one", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-clone-app-"));
  try {
    const https = bareRepo(root);
    const asked: string[] = [];
    const dest = path.join(root, "home", "app");
    // The real chooser (gitCredential.cloneSource) answers the https form when the App covers the repository.
    const ok = await cloneCheckout("git@github.com:acme/app.git", dest, "[TEST]", async (r) => { asked.push(r); return https; });
    expect(ok).toBe(true);
    expect(asked).toEqual(["git@github.com:acme/app.git"]);
    expect(execFileSync("git", ["-C", dest, "remote", "get-url", "origin"], { encoding: "utf-8" }).trim()).toBe(https);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a session moved here clones its repository only when the server knows it as this person's", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-clone-own-"));
  const priorDir = process.env.CODECAST_DIR;
  const remote = bareRepo(root);
  const dir = path.join(root, "codecast");
  fs.mkdirSync(dir);
  pointCodecastDir(dir);
  setSyncServiceForTests({ getProjectInfo: async () => ({ git_remote_url: remote }) } as never);
  const clones = () => fs.existsSync(path.join(dir, "reparented")) ? fs.readdirSync(path.join(dir, "reparented")) : [];
  try {
    const gone = path.join(root, "not-here", "app");
    expect(await ensureReparentedCheckoutForTests("conv-own-clone-test", gone, remote, false)).toBe("refused");
    // A server that says nothing about it is not a yes.
    expect(await ensureReparentedCheckoutForTests("conv-own-clone-test", gone, remote)).toBe("refused");
    expect(clones()).toEqual([]);
    expect(await ensureReparentedCheckoutForTests("conv-own-clone-test", gone, remote, true)).toMatchObject({ cloned: true });
    expect(clones()).toHaveLength(1);
  } finally {
    setSyncServiceForTests(null);
    if (priorDir === undefined) delete process.env.CODECAST_DIR;
    else pointCodecastDir(priorDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
