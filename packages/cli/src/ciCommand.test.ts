import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { landingCi } from "./workflow/landingCi.js";

// Each case starts the CLI several times, which a busy machine makes slow.
setDefaultTimeout(60_000);

const root = mkdtempSync(join(tmpdir(), "ci-request-"));
const origin = join(root, "acme", "project");
const checkout = join(root, "checkout");
const offline = join(root, "offline");
mkdirSync(origin, { recursive: true });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd, encoding: "utf8" }).trim();
function commit(cwd: string, message: string) {
  git(cwd, "commit", "--allow-empty", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}
git(origin, "init", "-q", "-b", "main");
const older = commit(origin, "older");
git(root, "clone", "-q", origin, checkout);
const branch = commit(checkout, "branch");
const tip = commit(origin, "new main");
git(root, "init", "-q", offline);
git(offline, "remote", "add", "origin", join(root, "missing", "acme", "project"));

writeFileSync(join(root, "gh"), `#!/bin/sh
[ "$*" = "api repos/acme/project/compare/$SHA...main --jq .status" ] || exit 2
[ -n "$COMPARE" ] || exit 1
echo "$COMPARE"
`, { mode: 0o755 });

// Run the real command with its own process.exit. Echo the POST in the JSON result.
function request(cwd: string, sha: string, args: string[] = [], compare = "") {
  const script = `
    import { Command } from "commander";
    import { registerCiCommand } from "./ciCommand.ts";
    const program = new Command();
    registerCiCommand(program, { getCliEndpoint: () => ({ siteUrl: "https://example.invalid" }) });
    globalThis.fetch = async (url, init) => {
      if (!url.endsWith("/cli/ci/request")) throw Error(url);
      return Response.json({ lease: JSON.parse(init.body) });
    };
    await program.parseAsync(${JSON.stringify(["ci", "request", sha, "--json", ...args])}, { from: "user" });
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: import.meta.dir,
    env: { ...process.env, CODECAST_CWD: cwd, PATH: root + ":" + process.env.PATH, SHA: sha, COMPARE: compare },
  });
  return { code: result.exitCode, error: result.stderr.toString().trim(), body: JSON.parse(result.stdout.toString() || "{}").lease };
}

const repository = "acme/project";
const repo = ["--repo", repository];
const refusal = `${branch} is not on main: ask again with cast ci request ${branch} --landing <branch>`;

test("a branch cannot request main CI, including a rerun", () => {
  for (const args of [[], ["--again"]]) {
    expect(request(checkout, branch, args, "ahead")).toEqual({ code: 1, error: refusal, body: undefined });
  }
});

test("refreshes stale main and accepts both its new tip and an older commit", () => {
  expect(request(checkout, tip).body).toEqual({ repository, sha: tip });
  expect(request(checkout, older, ["--again", "--os", "darwin"]).body).toEqual({ repository, sha: older, again: true, lane: "darwin" });
});

test("outside the requested checkout GitHub compares the commit to main", () => {
  for (const status of ["ahead", "identical"]) expect(request(root, older, repo, status).body).toEqual({ repository, sha: older });
  for (const status of ["behind", "diverged"]) expect(request(root, branch, repo, status).error).toBe(refusal);
  expect(request(checkout, tip, ["--repo", "other/project"]).code).toBe(1);
  expect(request(offline, tip, [], "identical").body).toEqual({ repository, sha: tip });
});

test("unverified commits receive recovery instructions and never reach the pool", () => {
  const result = request(root, tip, repo);
  expect(result.code).toBe(1);
  expect(result.body).toBeUndefined();
  expect(result.error).toContain("checkout");
  expect(result.error).toContain("--landing <branch>");
  expect(request(offline, tip).code).toBe(1);
  expect(request(root, "deadbeef", repo).error).toContain("40");
});

test("the CLI and Land send the same landing request even when main is unreadable", async () => {
  const expected = { repository, sha: branch, landing: "land/run_1", run_id: "run_1", again: true };
  expect(request(root, branch, [...repo, "--landing", expected.landing, "--run", "run_1", "--again"]).body).toEqual(expected);
  const asks: unknown[] = [];
  expect(await landingCi({
    repository, tip: branch, onto: older, at: checkout, runId: "run_1", again: true, gate: { on: true, name: null },
    exec: () => ({ status: 0, stdout: "", stderr: "" }), log: () => {},
    post: async (path, body) => {
      if (path === "/cli/ci/request") asks.push(body);
      return { status: "completed", conclusion: "success" };
    },
  })).toBeNull();
  expect(asks).toEqual([expected]);
});
