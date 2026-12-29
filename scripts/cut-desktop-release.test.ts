import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SEND_NOTHING_SENT } from "../packages/shared/contracts/lineDeploy";

// Each send test builds real git repositories, which takes over 5s on a busy machine.
setDefaultTimeout(60_000);

const SCRIPT = new URL("./cut-desktop-release.sh", import.meta.url).pathname;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  if (r.exitCode !== 0) throw new Error(String(r.stderr));
  return String(r.stdout).trim();
};

/** A main whose commits carry the given desktop versions (oldest first), one commit off main, and gh/curl/cast stubs that log what they were asked. */
function world(versions: string[], over: { busy?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cut-desktop-"));
  dirs.push(root);
  const repo = join(root, "repo");
  git(root, "init", "-q", "--bare", "origin.git");
  git(root, "clone", "-q", "origin.git", "repo");
  git(repo, "checkout", "-q", "-b", "main");
  mkdirSync(join(repo, "packages/electron"), { recursive: true });
  const shas: string[] = [];
  versions.forEach((version, i) => {
    writeFileSync(join(repo, "packages/electron/package.json"), JSON.stringify({ name: "electron", version }));
    writeFileSync(join(repo, "change"), String(i));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", `c${i}`);
    shas.push(git(repo, "rev-parse", "HEAD"));
  });
  git(repo, "push", "-q", "origin", "main");
  writeFileSync(join(repo, "change"), "off main");
  git(repo, "commit", "-qam", "off main");
  const offMain = git(repo, "rev-parse", "HEAD");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "log");
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> ${log}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("gh", `[[ "$1 $2" == "run list" && "$*" == *status* ]] && echo "${over.busy ?? ""}"\n[[ "$1 $2" == "run list" && "$*" == *url* ]] && echo https://github.com/codecast-sh/codecast/actions/runs/1\nexit 0`);
  stub("curl", "echo '{}'");
  stub("cast", "exit 0");
  const run = (args: string[], env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["bash", SCRIPT, ...args], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
    let calls = "";
    try { calls = readFileSync(log, "utf-8"); } catch {}
    return { code: r.exitCode, out: String(r.stdout) + String(r.stderr), calls };
  };
  return { shas, offMain, run };
}

const cutOf = (calls: string) => calls.match(/gh workflow run cut-desktop-release\.yml -R \S+ -f source_commit=([0-9a-f]{40})/)?.[1] ?? null;

describe("the desktop send (ct-112399)", () => {
  test("cuts the commit it is sent, the one CI passed, though main has moved past it", () => {
    const w = world(["1.1.0", "1.1.0", "1.1.0"]);
    const r = w.run([w.shas[1]], { CAST_DEPLOY_SHA: w.shas[1] });
    expect(r.code).toBe(0);
    expect(cutOf(r.calls)).toBe(w.shas[1]);
  });

  test("a commit from before main's last version bump cuts main's head, so the release never reuses the published version", () => {
    const w = world(["1.1.0", "1.1.0", "1.1.1"]);
    const r = w.run([w.shas[1]], { CAST_DEPLOY_SHA: w.shas[1] });
    expect(r.code).toBe(0);
    expect(cutOf(r.calls)).toBe(w.shas[2]);
  });

  test("with no commit named it cuts main's head", () => {
    const w = world(["1.1.0", "1.1.0"]);
    const r = w.run([]);
    expect(r.code).toBe(0);
    expect(cutOf(r.calls)).toBe(w.shas[1]);
  });

  test("a commit that is not on main is refused", () => {
    const w = world(["1.1.0"]);
    const r = w.run([w.offMain]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("is not a commit of main");
    expect(cutOf(r.calls)).toBeNull();
  });

  // A cut that sits in GitHub's queue holds the next send; a send that gave up on it never tried its commit.
  test("a send that gives up behind another cut says it sent nothing (SEND_NOTHING_SENT), so its commit is sent again", () => {
    const w = world(["1.1.0"], { busy: "77" });
    const r = w.run([w.shas[0]], { CUT_WAIT_SECONDS: "0" });
    expect(r.code).toBe(SEND_NOTHING_SENT);
    expect(r.out).toContain("Still waiting for the desktop release in flight");
    expect(cutOf(r.calls)).toBeNull();
  });

  test("both cuts give up waiting well before the Send station's timeout kills them, so they can say why", () => {
    const cast = readFileSync(new URL("../packages/cli/src/workflow/templates/line-deploy.cast", import.meta.url), "utf-8");
    const station = Number(cast.match(/^\s*send\s+\[.*?timeout=(\d+)/m)![1]);
    for (const script of ["cut-desktop-release.sh", "cut-cli-release.sh"]) {
      const wait = Number(readFileSync(new URL(`./${script}`, import.meta.url), "utf-8").match(/CUT_WAIT_SECONDS:-(\d+)/)![1]);
      expect([script, wait + 300 <= station]).toEqual([script, true]);
    }
  });
});

// The runner may be an Intel Mac, where electron-builder and clang build for Intel unless told otherwise (ct-119426).
describe("the desktop build is for Apple silicon on any runner", () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf-8");

  test("the workflow asks for arm64 and refuses an app with a part that lacks it", () => {
    const workflow = Bun.YAML.parse(read(".github/workflows/cut-desktop-release.yml")) as { jobs: Record<string, { steps: { run?: string }[] }> };
    const runs = Object.values(workflow.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ""));
    const builds = runs.flatMap((run) => run.split("\n")).filter((line) => /\bnpm run build\b/.test(line));
    expect(builds.length).toBeGreaterThan(0);
    for (const line of builds) expect(line).toContain("--arm64");
    expect(runs.some((run) => /lipo .*-verify_arch arm64/.test(run))).toBe(true);
  });

  test("the notifications module is compiled for arm64", () => {
    expect(read("packages/electron/scripts/build-native.sh")).toMatch(/clang\+\+[^\n]*-arch arm64/);
  });
});
