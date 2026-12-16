#!/usr/bin/env bun
// A CLI release on codecast's own machines, no GitHub Actions in it: scripts/cut-cli-release.sh --runner codecast
// (the cli deploy target's send) runs this. The release is the same two workflows GitHub ran, run by codecast's
// runner (`cast ci run --workflow`), each where it has to run:
//
//   1. Pick the source: the newest main commit after the last bump, holding the deploy's commit, with a green
//      codecast CI verdict (commit_ci, kind runner; scripts/ci/release-ci-verdict.ts pick).
//   2. Cut, on the signing Mac: cut-cli-release.yml with .codecast/release/cut.toml. It builds all five binaries,
//      signs and verifies the darwin ones and the helper, writes the manifest and uploads the staging objects. The
//      workflow is main's tip's, the source checked out by its own step, as GitHub ran it.
//   3. Re-read the verdict, then finalize on a Linux host: finalize-cli-release.yml with .codecast/release/finalize.toml
//      and the verdict as ci_verdict, its gate. Everything it checked before still runs: identity, byte-identical
//      rebuilds, staging bytes, immutable objects, the tag on the source commit plus the bump, the GitHub release, and
//      latest.json signed and published last.
//
// --dry-run builds, signs and verifies all five binaries (the cut's dry run) and has finalize rebuild the non-macOS
// three against the manifest and check the verdict, uploading, tagging and publishing nothing. Each phase's time is
// printed and written to <out>/timings.json.
//
// Where each half runs: --mac and --linux take `local` (this machine), `host:<id>` (a codecast cloud host, reached with
// `cast run --host <id>`, which runs the half unsandboxed in a fresh clone with the host's own cast and login), or an
// ssh host that has cast and a login (CLI_RELEASE_MAC, CLI_RELEASE_LINUX). Over ssh a Linux CI pool host runs finalize
// sandboxed; `local`, `host:` and a Mac run unsandboxed. A half's secrets come from the vault, read by the login of
// the machine it runs on.
//
//   bun scripts/cli-release-codecast.ts [--dry-run] [--mac <local|host>] [--linux <local|host>] [--repo <dir>]
//                                       [--source <sha>] [--workflow-ref <sha>] [--out <dir>]
//                                       [--deploy-sha <sha>]  (the deploy's commit; default CAST_DEPLOY_SHA)

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dryRun = args.includes("--dry-run");
const repo = path.resolve(flag("--repo") ?? process.cwd());
const mac = flag("--mac") ?? process.env.CLI_RELEASE_MAC ?? (process.platform === "darwin" ? "local" : "");
const linux = flag("--linux") ?? process.env.CLI_RELEASE_LINUX ?? (process.platform === "linux" ? "local" : "");
// The cast to run (`bun <path>/packages/cli/src/index.ts` runs a checkout's own).
const [cast, ...castPre] = (process.env.CAST_BIN ?? "cast").split(" ").filter(Boolean) as [string, ...string[]];
const out = path.resolve(flag("--out") ?? path.join(os.tmpdir(), `cli-release-${Date.now().toString(36)}`));
const deploySha = flag("--deploy-sha") ?? process.env.CAST_DEPLOY_SHA;
const waitSeconds = Number(process.env.CUT_WAIT_SECONDS ?? 4800);
const pollSeconds = Number(process.env.CUT_POLL_SECONDS ?? 15);

if (mac.startsWith("host:")) {
  console.error("The cut runs on the signing Mac, whose kept manifest the driver reads: --mac takes local or an ssh host.");
  process.exit(2);
}
if (!mac || !linux) {
  console.error("Name where each half runs: --mac <local|ssh host> and --linux <local|ssh host> (or CLI_RELEASE_MAC, CLI_RELEASE_LINUX).");
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const timings: Record<string, number> = {};
const t0 = Date.now();
async function phase<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
  const t = Date.now();
  console.log(`── ${name}`);
  try {
    return await fn();
  } finally {
    timings[name] = Math.round((Date.now() - t) / 100) / 10;
    console.log(`   ${name}: ${timings[name]}s`);
    writeFileSync(path.join(out, "timings.json"), `${JSON.stringify({ ...timings, total: Math.round((Date.now() - t0) / 100) / 10 }, null, 2)}\n`);
  }
}

const git = (a: string[]) => {
  const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf-8" });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

/**
 * What runs a half on a codecast cloud host (`host:<id>`): `cast run` sends this checkout as the working directory and
 * forwards no stdin, so the arguments ride in an env var, and the run gets a fresh clone of the public repository to
 * check out from. The host's own cast runs it, never the snapshot's, which may hold someone's uncommitted work.
 */
const HOST_RUN_SCRIPT = [
  "set -euo pipefail",
  'work=$(mktemp -d /tmp/cli-release.XXXXXX)',
  'trap \'rm -rf "$work"\' EXIT',
  'config="$PWD/$CLI_RELEASE_CONFIG"',
  'git clone -q --no-checkout "https://github.com/$CLI_RELEASE_REPOSITORY.git" "$work/repo"',
  'mapfile -t args < <(printf \'%s\' "$CLI_RELEASE_ARGS" | base64 -d | jq -r \'.[]\')',
  // The trap deletes the run's directory, so a red run prints its job logs' ends first, or its failure is lost.
  'code=0; cast "${args[@]}" --repo "$work/repo" --config "$config" --unsandboxed --out "$work/out" || code=$?',
  'if (( code != 0 )); then for log in "$work"/out/jobs/*.log; do [[ -f "$log" ]] && { echo "── ${log##*/} (last 80 lines)"; tail -n 80 "$log"; }; done; fi',
  'exit "$code"',
].join("\n");

/** `cast run`'s argv for one half on a cloud host. */
function hostRunArgs(host: string, runArgs: string[], config: string, repository = "codecast-sh/codecast"): string[] {
  return [
    "run", "--host", host, "-q", "--queue-wait", "1800",
    "--env", `CLI_RELEASE_ARGS=${Buffer.from(JSON.stringify(runArgs)).toString("base64")}`,
    "--env", `CLI_RELEASE_CONFIG=${config}`,
    "--env", `CLI_RELEASE_REPOSITORY=${repository}`,
    "--", "bash", "-c", HOST_RUN_SCRIPT,
  ];
}

/** One `cast ci run --workflow` on a machine, its output streamed with a prefix; resolves to its exit code. */
function runWorkflow(where: string, label: string, sha: string, workflow: string, config: string, extra: string[], dir: string): Promise<number> {
  const local = where === "local";
  const host = where.startsWith("host:") ? where.slice("host:".length) : null;
  const runArgs = ["ci", "run", sha, "--workflow", workflow, ...extra, ...(local ? ["--repo", repo, "--config", path.join(repo, config)] : host ? [] : ["--config", "/dev/stdin"]), ...(host ? [] : ["--out", dir])];
  const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const child = local
    ? spawn(cast, [...castPre, ...runArgs], { stdio: ["ignore", "pipe", "pipe"] })
    : host
      ? spawn(cast, [...castPre, ...hostRunArgs(host, runArgs, config)], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("ssh", ["-o", "BatchMode=yes", where, `bash -lc ${quoted(["cast", ...runArgs].map(quoted).join(" "))}`], { stdio: ["pipe", "pipe", "pipe"] });
  if (!local && !host) {
    child.stdin!.end(readFileSync(path.join(repo, config)));
  }
  const log = openSync(path.join(out, `${label}.log`), "a");
  const relay = (b: Buffer) => {
    for (const line of b.toString().split("\n").filter(Boolean)) console.log(`   [${label}] ${line}`);
    writeFileSync(log, b);
  };
  child.stdout!.on("data", relay);
  child.stderr!.on("data", relay);
  return new Promise((resolve) => child.on("close", (code) => { closeSync(log); resolve(code ?? 2); }));
}

/** A file the job kept, from the run's verdict directory on that machine. */
function kept(where: string, dir: string, job: string, file: string): string {
  const p = `${dir}/jobs/${job}-kept/${file}.gz`;
  const bytes = where === "local" ? (existsSync(p) ? readFileSync(p) : null) : (() => {
    const r = spawnSync("ssh", ["-o", "BatchMode=yes", where, `cat '${p}'`], { maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  })();
  if (!bytes) throw new Error(`${job} kept no ${file} (${where}:${p})`);
  return gunzipSync(bytes).toString("utf-8").trim();
}

function pickVerdict(): { source_commit: string; verdict: unknown } | null {
  const r = spawnSync("bun", [path.join(repo, "scripts/ci/release-ci-verdict.ts"), "pick", ...(deploySha ? ["--deploy-sha", deploySha] : [])], { cwd: repo, encoding: "utf-8" });
  if (r.status === 0) return JSON.parse(r.stdout);
  if (r.status !== 3) throw new Error(`reading codecast's CI verdicts: ${r.stderr.trim()}`);
  console.log(`   ${r.stderr.trim()}`);
  return null;
}

/** The verdict on one commit, as `pick` would hand it on (for an explicit --source). */
function verdictOn(sha: string): unknown {
  const r = spawnSync(cast, [...castPre, "ci", "show", sha, "--json", "--repo", "codecast-sh/codecast"], { encoding: "utf-8" });
  if (r.status !== 0) return null;
  const show = JSON.parse(r.stdout) as { sha?: string; runs?: Array<Record<string, unknown>> };
  const rows = (show.runs ?? []).filter((x) => x.kind === "runner" && x.name === "codecast-ci").map((x) => ({ ...x, sha: show.sha }));
  return rows.find((x) => x.status === "completed" && x.conclusion === "success") ?? rows.at(-1) ?? null;
}

// One release at a time from this machine (two on other machines collide at the tag, which finalize refuses).
const lockFile = path.join(git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).out, "codecast-cli-release.lock");
try {
  writeFileSync(lockFile, `${process.pid}\n`, { flag: "wx" });
} catch {
  const holder = Number(readFileSync(lockFile, "utf-8").trim());
  let alive = false;
  try { process.kill(holder, 0); alive = true; } catch {}
  if (alive) { console.error(`a CLI release is already running here (pid ${holder})`); process.exit(75); }
  writeFileSync(lockFile, `${process.pid}\n`);
}
const unlock = () => { try { if (readFileSync(lockFile, "utf-8").trim() === String(process.pid)) rmSync(lockFile); } catch {} };
process.on("exit", unlock);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));

try {
  if (git(["fetch", "-q", "origin", "main", "--tags"]).code !== 0) throw new Error("git fetch origin main failed");
  const workflowRef = flag("--workflow-ref") ?? git(["rev-parse", "origin/main"]).out;

  const picked = await phase("pick source (codecast CI verdict)", async () => {
    if (flag("--source")) return { source_commit: git(["rev-parse", flag("--source")!]).out, verdict: verdictOn(git(["rev-parse", flag("--source")!]).out) };
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const p = pickVerdict();
      if (p) return p;
      if (dryRun || Date.now() > deadline) return null;
      await Bun.sleep(pollSeconds * 1000);
    }
  });
  if (!picked) {
    if (!dryRun) throw new Error(`no main commit got a green codecast CI verdict in ${waitSeconds}s`);
    console.log("   dry run: no commit has a codecast verdict yet; cutting main's tip, and finalize's gate will say so");
  }
  const source = picked?.source_commit ?? workflowRef;
  console.log(`   source ${source.slice(0, 12)}, workflows from ${workflowRef.slice(0, 12)}${dryRun ? " (dry run)" : ""}`);

  const cutLocalDir = mac === "local" ? path.join(out, "cut") : `/tmp/cli-release-runs/${Date.now().toString(36)}-cut`;
  const cutCode = await phase("cut on the Mac (build, sign, verify, manifest, staging upload)", () =>
    runWorkflow(mac, "cut", workflowRef, ".github/workflows/cut-cli-release.yml", ".codecast/release/cut.toml",
      ["--os", "darwin", "--unsandboxed", ...(dryRun ? ["--input", "dry_run=true"] : []), ...(source !== workflowRef || !dryRun ? ["--input", `source_commit=${source}`] : [])], cutLocalDir));
  if (cutCode !== 0) throw new Error(`the cut ended ${cutCode === 1 ? "red" : "infra"} (log: ${path.join(out, "cut.log")})`);

  const manifest = JSON.parse(kept(mac, cutLocalDir, "build", "release-manifest.json")) as { version: string; source_commit: string };
  writeFileSync(path.join(out, "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const [major, minor, patch] = manifest.version.split(".").map(Number);
  const previous = `${major}.${minor}.${patch! - 1}`;
  const uploadedAfter = dryRun ? new Date().toISOString().replace(/\.\d+Z$/, "Z") : kept(mac, cutLocalDir, "build", "uploaded-after");

  // The gate reads the verdict again: a newer run on the source commit may have replaced the one picked.
  const verdict = await phase("re-read the CI verdict", () => verdictOn(source) ?? picked?.verdict ?? null);
  writeFileSync(path.join(out, "ci-verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`);

  const finDir = linux === "local" ? path.join(out, "finalize") : `/tmp/cli-release-runs/${Date.now().toString(36)}-finalize`;
  const finCode = await phase(dryRun ? "finalize dry run on Linux (identity, rebuilds, CI gate)" : "finalize on Linux (gate, immutable objects, tag, release, latest.json)", () =>
    runWorkflow(linux, "finalize", workflowRef, ".github/workflows/finalize-cli-release.yml", ".codecast/release/finalize.toml", [
      ...(linux === "local" ? ["--unsandboxed"] : []),  // host: adds it in HOST_RUN_SCRIPT
      "--input", `version=${manifest.version}`,
      "--input", `previous_version=${previous}`,
      "--input", `source_commit=${manifest.source_commit}`,
      "--input", `artifact_manifest=${JSON.stringify(manifest)}`,
      "--input", `uploaded_after=${uploadedAfter}`,
      "--input", "wait_minutes=30",
      "--input", `ci_verdict=${verdict ? JSON.stringify(verdict) : ""}`,
      ...(dryRun ? ["--input", "dry_run=true"] : []),
    ], finDir));
  if (finCode !== 0) throw new Error(`finalize ended ${finCode === 1 ? "red" : "infra"} (log: ${path.join(out, "finalize.log")})`);
  // latest.json now names the release: record the deploy live here rather than leave it to the server's poll of the
  // target's live reader, which runs every 5 minutes and added 2-4 minutes to every release.
  if (!dryRun && process.env.CAST_DEPLOY_ID) {
    const mark = spawnSync(cast, [...castPre, "ship", "mark", "--surface", "cli", "--sha", manifest.source_commit, "--version", manifest.version, "--deploy", process.env.CAST_DEPLOY_ID], { encoding: "utf-8" });
    if (mark.status !== 0) console.log(`   recording ${process.env.CAST_DEPLOY_ID} live failed (the live reader will catch it): ${(mark.stderr || mark.stdout).trim()}`);
  }
  console.log(`${dryRun ? "dry run passed" : `CLI ${manifest.version} released`} from ${manifest.source_commit.slice(0, 12)} in ${Math.round((Date.now() - t0) / 1000)}s; timings in ${path.join(out, "timings.json")}`);
} catch (err) {
  console.error(`release stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
