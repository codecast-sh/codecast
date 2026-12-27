import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the real deploy.sh in a throwaway repository with a fake `cast`, `npx` and `bun` on PATH: no real vault, key or
// deployment is in reach. The fake vault answers from `CAST_FAKE`, and writes down every call it gets.
const REPO = join(import.meta.dir, "..", "..", "..");
const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

type Vault = { ls?: string; lsFails?: string; refuses?: { code: number; says: string }; fills?: string };

function deploy(vault: Vault, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-key-"));
  made.push(dir);
  const [work, bin, pushed, calls, checked] = ["work", "bin", "pushed", "calls", "checked"].map((n) => join(dir, n)) as [string, string, string, string, string];
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    DEPLOY_NO_INTERACTIVE: "1", CONVEX_FRESHNESS_REMOTE: "origin", CAST_SHIP: "1", CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:9", ...extra,
  };
  const sh = (cwd: string, script: string) => {
    const r = spawnSync("bash", ["-ec", script], { cwd, env, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  sh(dir, "git init -q --bare -b main origin.git; git clone -q origin.git work 2>/dev/null; cd work; git checkout -q -B main");
  for (const f of ["packages/convex/deploy.sh", "scripts/convex-base-remote.sh", "scripts/convex-prod-env.sh"]) {
    mkdirSync(join(work, f, ".."), { recursive: true });
    cpSync(join(REPO, f), join(work, f));
  }
  sh(work, "git add -A; git commit -qm base; git push -q origin main");
  mkdirSync(bin);
  const shim = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  writeFileSync(join(dir, "ls.json"), vault.ls ?? "[]");
  shim("cast", `echo "$*" >> '${calls}'
case "$1 $2" in
  "vault ls") ${vault.lsFails ? `echo '${vault.lsFails}' >&2; exit 1` : `cat '${join(dir, "ls.json")}'`} ;;
  "vault run") ${vault.refuses ? `echo '${vault.refuses.says}' >&2; exit ${vault.refuses.code}` : `name="$3"; shift 4; exec env ${vault.fills ?? "CONVEX_SELF_HOSTED_ADMIN_KEY"}="stand-in for $name" "$@"`} ;;
esac`);
  shim("bun", `case "$*" in --no-env-file*) exec '${process.execPath}' "$@" ;; *typecheck.ts*) touch '${checked}' ;; esac`);
  shim("npx", `echo "\${CONVEX_SELF_HOSTED_ADMIN_KEY:-none}" > '${pushed}'`);
  const r = spawnSync("bash", [join(work, "packages/convex/deploy.sh")], { cwd: work, env, encoding: "utf-8" });
  const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf-8").trim() : null);
  return { code: r.status, stderr: r.stderr, key: read(pushed), checked: existsSync(checked), calls: (read(calls) ?? "").split("\n").filter(Boolean) };
}

const row = (name: string, more: object = {}) => ({ name, status: "ready", ...more });
const OWN = JSON.stringify([row("convex-deploy-key")]);

test("the entry is there: the deploy uses it and never touches the general one", () => {
  const r = deploy({ ls: OWN });
  expect(r).toMatchObject({ code: 0, key: "stand-in for convex-deploy-key" });
  expect(r.calls.join("\n")).not.toContain("convex-admin-key");
});

test("the entry is missing: the general one is used, also when another entry only resembles it", () => {
  for (const ls of ["[]", JSON.stringify([row("old-convex-deploy-key"), row("notes", { note: "convex-deploy-key" })])]) {
    const r = deploy({ ls });
    expect(r).toMatchObject({ code: 0, key: "stand-in for convex-admin-key" });
    expect(r.calls.filter((c) => c.startsWith("vault run convex-deploy-key"))).toEqual([]);
  }
});

test("the vault refuses the entry or waits for a person: the deploy stops at once with that message and code, and tries no other entry", () => {
  for (const refuses of [{ code: 1, says: "convex-deploy-key is restricted to others" }, { code: 3, says: "Ask first: waiting on a decision" }]) {
    const r = deploy({ ls: JSON.stringify([row("convex-deploy-key", { status: "locked" })]), refuses });
    expect(r).toMatchObject({ code: refuses.code, key: null, checked: false });
    expect(r.stderr).toContain(refuses.says);
    expect(r.calls.join("\n")).not.toContain("convex-admin-key");
  }
});

test("the vault cannot be reached, or its answer cannot be read: the deploy stops and reads no entry", () => {
  for (const vault of [{ lsFails: "could not reach codecast" }, { ls: "Bad gateway" }, { ls: '{"error":"nope"}' }, { ls: "" }] as Vault[]) {
    const r = deploy(vault);
    expect(r).toMatchObject({ code: 1, key: null, checked: false });
    expect(r.stderr).toContain(vault.lsFails ?? "could not be read");
    expect(r.calls.filter((c) => c.startsWith("vault run"))).toEqual([]);
  }
});

test("an entry that fills another variable stops the deploy instead of leaving the CLI to find a key elsewhere", () => {
  const r = deploy({ ls: OWN, fills: "CONVEX_DEPLOY_KEY" });
  expect(r).toMatchObject({ code: 1, key: null, checked: false });
  expect(r.stderr).toContain("does not fill CONVEX_SELF_HOSTED_ADMIN_KEY");
});

test("a shell that carries the key deploys with it and asks the vault nothing", () => {
  const r = deploy({ lsFails: "must not be asked" }, { CONVEX_SELF_HOSTED_ADMIN_KEY: "stand-in from the shell" });
  expect(r).toMatchObject({ code: 0, key: "stand-in from the shell" });
  expect(r.calls.filter((c) => c.startsWith("vault"))).toEqual([]);
});

test("run.sh and fetch.sh keep the general entry", () => {
  for (const f of ["packages/convex/run.sh", "scripts/ship-to-live/fetch.sh"]) {
    const text = readFileSync(join(REPO, f), "utf-8");
    expect(text).not.toMatch(/convex-deploy-key|use_convex_deploy_key/);
  }
  const sourced = spawnSync("bash", ["-c", `. '${join(REPO, "scripts/convex-prod-env.sh")}'; echo "\${CONVEX_WITH_KEY[*]}"`], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf-8" });
  expect(sourced.stdout.trim()).toBe("cast vault run convex-admin-key --");
});
