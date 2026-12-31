// A pool host that cannot get a run going says so when it gives the lease back or ends it, whichever step failed, so
// the server gives it no more for a while (convex ciLeases.ts); a run that began and then broke says nothing of the
// kind. runCi in a process of its own, with sudo, systemctl and flock shimmed and a real git mirror.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unstarted-"));
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const mirror = path.join(dir, "mirror.git"), bin = path.join(dir, "bin"), driver = path.join(dir, "driver.ts");
let sha = "";

beforeAll(() => {
  const origin = path.join(dir, "origin");
  fs.mkdirSync(origin);
  const git = (...args: string[]) => execFileSync("git", ["-C", origin, ...args], { encoding: "utf-8", env }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  sha = git("rev-parse", "HEAD");
  execFileSync("git", ["clone", "-q", "--bare", origin, mirror]);
  fs.mkdirSync(bin);
  const shim = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  shim("flock", 'shift\nexec "$@"');
  shim("systemctl", "echo inactive");
  // The hand-over reads the job on stdin; systemd-run starts the inner half, which here only leaves its files.
  shim("sudo", `case "$*" in
*systemd-run*) [ "$CASE" = no-unit ] && exit 1; [ -d "$LEFT" ] && cp "$LEFT"/* "$OUT"/; exit 0;;
*install*) cat > /dev/null; [ "$CASE" = no-sudo ] && exit 1; exit 0;;
esac`);
  fs.writeFileSync(driver, `
    import fs from "node:fs";
    import path from "node:path";
    import { brokeBefore, runCi } from ${JSON.stringify(path.join(import.meta.dir, "command.ts"))};
    Object.defineProperty(process, "platform", { value: "linux" });
    const { CASE, OUT, LEFT, SHA } = process.env as Record<string, string>;
    const verdict = (status: string, conclusion?: string) => ({ version: 1, repository: "o/r", sha: SHA, name: "ci", kind: "main", host: "h1", run_id: "castci-x", started_at: 1, status, ...(conclusion ? { conclusion } : {}), jobs: [] }) as any;
    fs.mkdirSync(LEFT, { recursive: true });
    if (CASE === "broke-midway" || CASE === "died-midway") fs.writeFileSync(path.join(LEFT, "verdict.json"), JSON.stringify(verdict("in_progress")));
    if (CASE === "no-slot" || CASE === "broke-midway") brokeBefore(LEFT, verdict("completed", "infra"));
    const said: any[] = [];
    await runCi(SHA, { repo: process.env.MIRROR, config: process.env.TOML, os: "linux", out: OUT, lease: SHA.slice(0, 12) + "-a1", attempt: Number(process.env.ATTEMPT) }, {
      post: async (route, body) => { said.push([route.split("/").pop(), body.unstarted ?? false]); return {}; },
      readVault: async () => ({}), record: async () => ({ written: true }), repositoryOf: () => "o/r", log: () => {},
    }).catch(() => {});
    console.log(JSON.stringify(said));
  `);
}, 60_000);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const run = (name: string, attempt: number) => new Promise<unknown>((resolve, reject) => {
  const at = path.join(dir, `${name}-${attempt}`), home = path.join(at, "home");
  fs.mkdirSync(home, { recursive: true });
  const toml = path.join(at, "ci.toml");
  fs.writeFileSync(toml, `repository = "o/r"\nname = "ci"\n[host]\nmirror = ${JSON.stringify(mirror)}\nstate = ${JSON.stringify(path.join(at, "state"))}\n`);
  execFile(process.execPath, [driver], { env: { ...env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CASE: name, ATTEMPT: String(attempt), OUT: path.join(at, "out"), LEFT: path.join(at, "left"), SHA: sha, MIRROR: mirror, TOML: toml } }, (err, stdout, stderr) => {
    try { resolve(JSON.parse(stdout.trim().split("\n").at(-1)!)); } catch { reject(new Error(`${err?.message ?? ""}\n${stdout}\n${stderr}`)); }
  });
});

describe("a run that never began", () => {
  // The first attempt goes back to the queue, the second ends the lease.
  for (const [attempt, route] of [[1, "release"], [2, "finish"]] as const) {
    test(`attempt ${attempt} says so in its ${route}, and one that began does not`, async () => {
      const cases = ["no-sudo", "no-unit", "no-verdict", "no-slot", "broke-midway", "died-midway"];
      const said = await Promise.all(cases.map((c) => run(c, attempt)));
      expect(Object.fromEntries(cases.map((c, i) => [c, said[i]]))).toEqual({
        "no-sudo": [[route, true]], "no-unit": [[route, true]], "no-verdict": [[route, true]], "no-slot": [[route, true]],
        "broke-midway": [[route, false]], "died-midway": [[route, false]],
      });
    }, 60_000);
  }
});
