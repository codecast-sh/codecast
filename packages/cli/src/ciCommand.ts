// `cast ci`: our own CI runner's verdict per commit (ct-102083). `record` stores a run's verdict.json and the job
// logs beside it (each a gzipped tail in codecast's file storage); `show` and `log` read a commit's verdict back.
// A runner's rows decide a target's deploys only when its deploy.toml names it (`ci_workflow = "runner:<name>"`).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Command } from "commander";
import { apiPost, apiUpload, type PublishDeps } from "./castApi.js";
import { commandGroup } from "./commandGroupLookup.js";
import { checkoutRepository } from "./checkoutWords.js";
import { fitJobs, logTail, parseRunnerVerdict, type RunnerVerdict } from "@codecast/shared/contracts/ciVerdict";
import { mapLimit } from "@codecast/shared/async";
import { parseDuration } from "@codecast/shared/time";
import { execFileAsync, execFileSync } from "./proc.js";
import { failureLines, failureReport, gitHistory, NO_HISTORY, type CiLeaseRow, type CiRunRow, type History } from "./ciFailures.js";

const DOWNLOAD_TIMEOUT_MS = 120_000;
/** `cast ci record` exit when the stored run stands over the one sent: nothing was written. */
export const NOT_RECORDED_EXIT = 3;

function repositoryOf(opt: string | undefined): string {
  const repo = opt ?? checkoutRepository(process.env.CODECAST_CWD || process.cwd());
  if (!repo) throw new Error("Not in a checkout with an origin remote; pass --repo owner/name.");
  return repo;
}

/**
 * Whether main holds a commit: its head or any ancestor. The checkout answers after a fresh fetch, so a commit pushed a
 * moment ago passes; GitHub answers when this is no checkout of the repository, the fetch fails, or the checkout is
 * shallow and its history may stop before the commit. null when neither can say.
 */
async function onMain(repository: string, sha: string, cwd: string): Promise<boolean | null> {
  const { isAncestor } = await import("./land/replay.js");
  const options = { cwd, encoding: "utf8", timeout: 30_000 } as const;
  if (checkoutRepository(cwd)?.toLowerCase() === repository.toLowerCase()) {
    try {
      await execFileAsync("git", [
        "-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--no-prune", "--no-tags", "--no-write-fetch-head",
        "origin", "+refs/heads/main:refs/remotes/origin/main",
      ], options);
      if (await isAncestor(cwd, sha, "refs/remotes/origin/main")) return true;
      const shallow = await execFileAsync("git", ["rev-parse", "--is-shallow-repository"], options);
      if (shallow.stdout.trim() === "false") return false;
    } catch {
      // A failed fetch or missing object leaves GitHub to answer.
    }
  }

  // With the requested commit as the base, "ahead" means main contains it.
  try {
    const { stdout } = await execFileAsync("gh", ["api", `repos/${repository}/compare/${sha}...main`, "--jq", ".status"], options);
    switch (stdout.trim()) {
      case "identical": case "ahead": return true;
      case "behind": case "diverged": return false;
    }
  } catch {
    // GitHub could not compare the two commits.
  }
  return null;
}

/**
 * A request without --landing is a run of main: the pool serves it ahead of landings and may queue it for a nightly's
 * paid tests, so a commit main does not hold is refused here (ct-119977).
 */
async function requireMainCommit(repository: string, sha: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`"${sha}" is not a full 40-character commit sha.`);
  const verified = await onMain(repository, sha, process.env.CODECAST_CWD || process.cwd());
  if (verified === null) throw new Error(`Could not verify ${sha} against main in ${repository} using Git or GitHub. Run inside a checkout of ${repository}, or use --landing <branch> for a landing.`);
  if (!verified) throw new Error(`${sha} is not on main: ask again with cast ci request ${sha} --landing <branch>`);
}

/** How many of a verdict's job logs are uploaded at once. */
const LOG_UPLOADS = 12;

/** A job's log, its tail gzipped, uploaded as this caller's own (record claims it): the storage id. */
async function uploadLog(deps: PublishDeps, file: string): Promise<string> {
  const body = zlib.gzipSync(logTail(fs.readFileSync(file)));
  const r = await apiUpload(deps, "/cli/artifacts/upload", new Blob([new Uint8Array(body)], { type: "application/gzip" }), { exitOnError: false });
  if (typeof r?.upload_id !== "string") throw new Error("log upload returned no id");
  return r.upload_id;
}

/**
 * Read verdict.json, upload each job's log beside it, and store the verdict. `logs: false` stores the verdict alone
 * (a running verdict's heartbeat, which keeps its row fresh without uploading logs still being written).
 */
export async function recordVerdict(deps: PublishDeps, file: string, log: (line: string) => void = console.log, o: { logs?: boolean } = {}) {
  const parsed = parseRunnerVerdict(JSON.parse(fs.readFileSync(file, "utf-8")));
  if ("problems" in parsed) throw new Error(`${file} breaks the verdict contract:\n  ${parsed.problems.join("\n  ")}`);
  const v: RunnerVerdict = parsed.verdict;
  const dir = path.dirname(path.resolve(file));
  // Side by side: one after another, the 35 logs of a run took up to two and a half minutes to store on a busy backend
  // (2026-12-29), while its verdict and its host waited.
  const jobs = await mapLimit(fitJobs(v.jobs), LOG_UPLOADS, async (j) => {
    const logFile = j.log ? path.join(dir, j.log) : null;
    const has = o.logs !== false && !!logFile && fs.existsSync(logFile);
    if (o.logs !== false && logFile && !has) log(`${j.name}: no log at ${j.log}; recording the job without one`);
    const { log: _l, ...rest } = j;
    return { ...rest, ...(has ? { log_storage_id: await uploadLog(deps, logFile!) } : {}) };
  });
  return apiPost(deps, "/cli/ci/record", {
    repository: v.repository, sha: v.sha, name: v.name, run_kind: v.kind, host: v.host, run_id: v.run_id,
    started_at: v.started_at, status: v.status, ...(v.conclusion ? { conclusion: v.conclusion } : {}),
    ...(v.same_config !== undefined ? { same_config: v.same_config } : {}), jobs,
  }, { exitOnError: false, retries: 2 });
}

/** `cast ci runners` as lines: whether the list is on, what it names, and each machine that spoke for the CI lately. */
export function runnerLines(r: any): string[] {
  if (!r.pool) return [`${r.repository} has no CI pool.`];
  return [
    r.on ? `${r.repository} takes CI verdicts only from machines reserved "ci: ${r.repository}"${r.runners.length ? ` and ${r.runners.map((x: any) => x.device_id.slice(0, 8)).join(", ")}` : ""}` : `${r.repository} takes CI verdicts from any machine of a team admin`,
    ...r.spoke.map((s: any) => `  ${s.counts ? "ok  " : "NO  "} ${s.host}  ${s.device_id?.slice(0, 8) ?? "no machine"}  ${new Date(s.at).toLocaleString()}${s.counts ? "" : `  ${r.on ? "" : "with the list on: "}${s.refused}`}`),
  ];
}

const MARK: Record<string, string> = { success: "ok  ", failure: "FAIL", skipped: "skip", infra: "INFR" };

/** A commit's CI as lines: each runner verdict with its jobs and failing tests, then every other run in one line each. */
export function showLines(r: any): string[] {
  if (!r.sha) return [`No CI recorded on that commit in ${r.repository}.`];
  const out = [`${r.repository} ${r.sha}`];
  const recorded = new Set(r.runs.filter((x: any) => x.kind === "runner" && x.status === "completed").map((x: any) => x.run_kind ?? "main"));
  for (const q of (r.requests ?? []).filter((x: any) => !recorded.has(x.run_kind))) {
    out.push("", `${q.run_kind === "landing" ? `landing run of ${q.landing}` : "main run"} on ${q.lane}: ${q.status}${q.conclusion ? ` (${q.conclusion})` : ""}${q.host ? ` on ${q.host}` : ""}, attempt ${q.attempts}`);
  }
  for (const run of r.runs.filter((x: any) => x.kind === "runner")) {
    out.push("", `${run.name} (${run.run_kind ?? "main"} run${run.main_verdict_at ? " main took as its own" : ""} on ${run.host ?? "?"}, run ${run.run_id ?? "?"}): ${run.status === "completed" ? run.conclusion : run.status}`);
    for (const j of run.jobs) {
      out.push(`  ${MARK[j.conclusion] ?? j.conclusion.padEnd(4)} ${j.name}${j.counts ? "" : " (does not count)"}  ${j.seconds}s${j.has_log ? "" : "  no log"}${j.note ? `  ${j.note}` : ""}`);
      for (const f of j.failing) out.push(`       ${f.file ?? "?"}${f.line ? `:${f.line}` : ""}  ${f.test ?? ""}${f.assertion ? `: ${f.assertion}` : ""}`);
    }
  }
  const others = r.runs.filter((x: any) => x.kind !== "runner");
  if (others.length) {
    out.push("", "Other CI on this commit:");
    for (const o of others) out.push(`  ${o.name} (${o.kind}): ${o.status === "completed" ? o.conclusion : o.status}${o.url ? `  ${o.url}` : ""}`);
  }
  return out;
}

type PostAnswer = { sha: string; posts: Array<{ run_kind: string; posted: boolean; state?: string; reason?: string }> };

/** What `cast ci post` did, a line per run codecast holds on the commit; ok only when GitHub took every one. */
export function postReport(r: PostAnswer): { lines: string[]; ok: boolean } {
  if (!r.posts.length) return { lines: [`Nothing to post: codecast holds no CI run on ${r.sha.slice(0, 12)}.`], ok: false };
  return {
    lines: r.posts.map((p) => `${p.run_kind} run of ${r.sha.slice(0, 12)}: ${p.posted ? `posted ${p.state}` : `not posted: ${p.reason ?? "no reason given"}`}`),
    ok: r.posts.every((p) => p.posted),
  };
}

/** Verdicts this far before the window are read too, as the bases its first red runs are compared with. */
const BASE_MARGIN_MS = 3 * 86_400_000;

/** The repository's history from this checkout's git, when this is a checkout of it; else none. */
function historyFor(repository: string, since: number): { history: History; from: string | null } {
  const cwd = process.env.CODECAST_CWD || process.cwd();
  if (checkoutRepository(cwd)?.toLowerCase() !== repository.toLowerCase()) return { history: NO_HISTORY, from: null };
  const git = (args: string[]) => {
    try { return execFileSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; }
  };
  const ref = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.trim() || "origin/main";
  return { history: gitHistory(ref, git, since), from: ref };
}

export function registerCiCommand(program: Command, deps: PublishDeps): void {
  const ci = program.command("ci").description(commandGroup("ci").description);
  const fail = (err: unknown) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); };

  ci.command("record")
    .description("Store a runner's verdict.json and upload the job logs beside it (exit 0 written, 3 the stored run stands, 1 refused)")
    .requiredOption("--file <path>", "The run's verdict.json (logs are read relative to it)")
    .option("--json", "Machine-readable output")
    .action(async (opts) => {
      try {
        const r = await recordVerdict(deps, opts.file, opts.json ? () => {} : console.log);
        if (opts.json) console.log(JSON.stringify(r));
        else console.log(r.written ? `Recorded ${r.sha.slice(0, 12)}: ${r.status === "completed" ? r.conclusion : r.status}` : `Not recorded: the stored run ${r.run_id} on ${r.sha.slice(0, 12)} (${r.status === "completed" ? r.conclusion : r.status}) stands, since this one is older or the same run still in progress`);
        if (!r.written) process.exit(NOT_RECORDED_EXIT);
      } catch (err) { fail(err); }
    });

  ci.command("run")
    .description("Run a commit's CI here, the jobs its ci.yml runs for the event (with .codecast/ci.toml), and record the verdict (exit 0 green, 1 red, 2 infra, 3 refused by the host's admission)")
    .argument("<sha>", "The commit (a sha or a ref the repository resolves)")
    .option("--repo <dir>", "The repository's checkout (default: this directory)")
    .option("--event <event>", "push (a push to main, the default), pull_request (a landing candidate merged onto main), or workflow_dispatch (with --workflow)")
    .option("--workflow <file>", "Run this workflow (repo-relative) on workflow_dispatch instead of ci.toml's, never recorded as the commit's CI (a CLI release)")
    .option("--input <name=value>", "A workflow_dispatch input; repeat for each", (kv: string, acc: string[] = []) => [...acc, kv])
    .option("--before <sha>", "A push's previous head (default: the commit's first parent)")
    .option("--base <sha>", "A pull request's base (default: main's tip)")
    .option("--landing <branch>", "A landing candidate's branch; implies --event pull_request")
    .option("--fork-pr <number>", "The pull request a fork's head came from (the daemon passes it from the lease, once the server cleared its people): the sha must be on it, not on --landing's branch", (v: string) => Number.parseInt(v, 10))
    .option("--only <jobs>", "Only these jobs and what they need (a partial run, never recorded)")
    .option("--os <os>", "The lane: linux or darwin (default: this machine's)")
    .option("--unsandboxed", "Run the steps as you, in a temp HOME, with no isolation (a laptop, or the macOS lane)")
    .option("--out <dir>", "The verdict directory (default: ~/ci/runs/<sha>-<os> on a host, a temp dir unsandboxed)")
    .option("--no-record", "Leave the verdict on disk; record nothing")
    .option("--config <file>", "A ci.toml to use instead of the repository's own (before the repository commits one)")
    .option("--repository <owner/name>", "The repository, when ci.toml does not name it and --repo is not its checkout")
    .option("--lease <run-id>", "Run under a CI pool lease (the daemon's duty claims it): heartbeat it and finish it")
    .option("--attempt <n>", "Which claim of the lease this is (the daemon passes it): an infra first attempt is queued again for another host", (v: string) => Number.parseInt(v, 10))
    .action(async (sha, opts) => {
      try {
        const { runCi } = await import("./ciRun/command.js");
        const { readSecrets } = await import("./secrets/command.js");
        const { ciSecretValue } = await import("./secrets/inject.js");
        const inputs: Record<string, string> = {};
        for (const kv of (opts.input ?? []) as string[]) {
          const eq = kv.indexOf("=");
          if (eq < 1) throw new Error(`--input ${kv} is not name=value`);
          inputs[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        const dispatch = !!opts.workflow || opts.event === "workflow_dispatch";
        if (dispatch && !opts.workflow) throw new Error("--event workflow_dispatch needs --workflow <file>");
        const { input: _input, ...rest } = opts;
        const code = await runCi(sha, { ...rest, ...(dispatch ? { event: "workflow_dispatch", inputs } : {}), record: dispatch ? false : opts.record }, {
          log: (l) => console.log(l),
          post: (route, body) => apiPost(deps, route, body, { exitOnError: false, retries: 2 }),
          repositoryOf: (dir) => checkoutRepository(dir),
          record: async (file, o) => recordVerdict(deps, file, () => {}, o),
          readVault: async (names) => {
            const out: Record<string, string> = {};
            for (const s of await readSecrets(deps, names, "run", "codecast CI run")) {
              const v = ciSecretValue(s);
              if ("value" in v) out[s.name] = v.value;
            }
            return out;
          },
        });
        process.exit(code);
      } catch (err) { fail(err); }
    });

  ci.command("run-inner", { hidden: true })
    .description("The root half of a sandboxed run (cast ci run starts it)")
    .argument("<job>", "The root-only job file")
    .action(async (job) => {
      try {
        const { runInner } = await import("./ciRun/command.js");
        process.exit(await runInner(job));
      } catch (err) { fail(err); }
    });

  ci.command("request")
    .description("Ask the repository's CI pool to run a commit (idempotent: a sha already asked for stands unless --again)")
    .argument("<sha>", "The commit (a full 40-character sha), on main unless --landing names its branch")
    .option("--landing <branch>", "A landing candidate: test the branch merged onto the pool's branch")
    .option("--again", "Run a finished commit again")
    .option("--os <os>", "The lane: linux or darwin (default linux)")
    .option("--run <id>", "The flow run asking for a landing run (default: $run_id, which a station has): the pool serves the repository lease holder's run first")
    .option("--repo <owner/name>", "Repository (default: this checkout's origin)")
    .option("--json", "Machine-readable output")
    .action(async (sha, opts) => {
      try {
        const run = opts.landing ? (opts.run || process.env.run_id || "") : "";
        const repository = repositoryOf(opts.repo);
        if (!opts.landing) await requireMainCommit(repository, sha);
        const r = await apiPost(deps, "/cli/ci/request", {
          repository, sha, ...(opts.os ? { lane: opts.os } : {}), ...(opts.landing ? { landing: opts.landing } : {}), ...(opts.again ? { again: true } : {}), ...(run ? { run_id: run } : {}),
        }, { exitOnError: false });
        const kind = r.lease.landing ? `landing run of ${r.lease.landing}` : "main run";
        console.log(opts.json ? JSON.stringify(r, null, 2) : `${r.requested ? "Requested" : "Already asked for"}: ${kind} of ${r.lease.sha.slice(0, 12)} on ${r.lease.lane}, ${r.status}${r.conclusion ? ` (${r.conclusion})` : ""}${r.lease.host ? ` on ${r.lease.host}` : ""}`);
      } catch (err) { fail(err); }
    });

  ci.command("early")
    .description("Run a change's quick tests here as it would land now, then ask the repository's CI pool about it and do not wait: the change flow asks as the review starts and after each fix, and Land reads the answer (exit 7 when a quick test fails, with its brief, and CI is not asked)")
    .argument("<ref>", "The change's last commit, in this checkout")
    .option("--into <branch>", "The default branch", "main")
    .option("--run <id>", "The flow run asking (default: $run_id)")
    .action(async (ref, opts) => {
      const at = process.env.CODECAST_CWD || process.cwd();
      try {
        const runId = opts.run || process.env.run_id || "";
        if (!/^[\w-]+$/.test(runId)) throw new Error("Name the run asking: --run <id>.");
        const { askEarly } = await import("./workflow/earlyCi.js");
        const { defaultExec } = await import("./lineMerge.js");
        const head = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: at, encoding: "utf-8" }).trim();
        const asked = await askEarly({ repository: repositoryOf(undefined), runId, exec: defaultExec, at, into: opts.into, head, post: (route, body) => apiPost(deps, route, body, { exitOnError: false, retries: 2 }), log: (l) => console.error(l) });
        console.log(asked.line);
        if (asked.red) process.exitCode = 7;
      } catch (err) { fail(err); }
    });

  ci.command("judge")
    .description("Have the repository's CI pool judge a change's commit as Land would, after its quick tests here, and wait: a flow can run it before Land (exit 0 green, 1 red with what failed, 3 no verdict)")
    .argument("<ref>", "The commit, in this checkout")
    .option("--base <ref>", "The default branch as origin has it", "origin/main")
    .option("--run <id>", "The flow run asking (default: $run_id); the commit is tested from a branch of its own, deleted after")
    .action(async (ref, opts) => {
      const at = process.env.CODECAST_CWD || process.cwd();
      try {
        const runId = opts.run || process.env.run_id || "";
        if (!/^[\w-]+$/.test(runId)) throw new Error("Name the run asking: --run <id>.");
        const { checkCi } = await import("./workflow/checkCi.js");
        const { defaultExec } = await import("./lineMerge.js");
        const shaOf = (r: string) => execFileSync("git", ["rev-parse", "--verify", `${r}^{commit}`], { cwd: at, encoding: "utf-8" }).trim();
        const { quickCheck } = await import("./workflow/quickTests.js");
        const sha = shaOf(ref), onto = shaOf(opts.base);
        const quick = await quickCheck({ exec: defaultExec, at, sha, onto, log: (l) => console.log(l) });
        if (quick) {
          console.log(quick.brief(sha));
          process.exit(1);
        }
        const found = await checkCi({
          repository: repositoryOf(undefined), sha, onto, runId, at,
          exec: defaultExec, log: (l) => console.log(l), post: (route, body) => apiPost(deps, route, body, { exitOnError: false, retries: 2 }),
        });
        console.log(found.line);
        process.exit({ green: 0, red: 1, none: 3 }[found.verdict]);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(3);
      }
    });

  ci.command("gate")
    .description("Whether Land pushes onto main only a commit this repository's CI pool passed as a landing run; on or off switches it, with no commit, so a dead pool never blocks turning it off")
    .argument("[state]", "on or off (default: print it)")
    .option("--repo <owner/name>", "Repository (default: this checkout's origin)")
    .option("--json", "Machine-readable output")
    .action(async (state: string | undefined, opts) => {
      try {
        if (state !== undefined && state !== "on" && state !== "off") throw new Error(`"${state}" is not on or off.`);
        const r = await apiPost(deps, "/cli/ci/gate", { repository: repositoryOf(opts.repo), ...(state ? { on: state === "on" } : {}) }, { exitOnError: false });
        const since = r.at ? `, since ${new Date(r.at).toLocaleString()} (${r.by})` : "";
        console.log(opts.json ? JSON.stringify(r, null, 2) : `${r.repository}: ${r.on ? `lands only on a green ${r.name ?? "CI"} landing run` : "lands without waiting on CI"}${since}`);
      } catch (err) { fail(err); }
    });

  ci.command("runners")
    .description("Which machines may speak for this repository's CI; --on takes verdicts only from machines reserved \"ci: <owner/name>\" and those added, --off from any machine of a team admin")
    .option("--on", "Take verdicts only from the listed machines")
    .option("--off", "Take verdicts from any machine of a team admin")
    .option("--add <device>", "Add a machine of yours by its device id (cast machines); repeat for each", (d: string, acc: string[] = []) => [...acc, d])
    .option("--remove <device>", "Take a machine off the list; repeat for each", (d: string, acc: string[] = []) => [...acc, d])
    .option("--force", "Even though a machine that ran the CI in the last 7 days would be refused")
    .option("--repo <owner/name>", "Repository (default: this checkout's origin)")
    .option("--json", "Machine-readable output")
    .action(async (opts) => {
      try {
        if (opts.on && opts.off) throw new Error("--on or --off, not both.");
        const repository = repositoryOf(opts.repo);
        if (opts.on || opts.off || opts.add || opts.remove) {
          await apiPost(deps, "/cli/ci/runners/set", {
            repository, ...(opts.on ? { on: true } : opts.off ? { on: false } : {}), ...(opts.add ? { add: opts.add } : {}), ...(opts.remove ? { remove: opts.remove } : {}), ...(opts.force ? { force: true } : {}),
          }, { exitOnError: false });
        }
        const r = await apiPost(deps, "/cli/ci/runners", { repository }, { read: true, exitOnError: false });
        console.log(opts.json ? JSON.stringify(r, null, 2) : runnerLines(r).join("\n"));
      } catch (err) { fail(err); }
    });

  ci.command("show")
    .description("A commit's CI: the runner's jobs and failing tests, and every other run on it")
    .argument("<sha>", "The commit (7 or more hex characters)")
    .option("--repo <owner/name>", "Repository (default: this checkout's origin)")
    .option("--json", "Machine-readable output")
    .action(async (sha, opts) => {
      try {
        const r = await apiPost(deps, "/cli/ci/show", { repository: repositoryOf(opts.repo), sha }, { read: true, exitOnError: false });
        console.log(opts.json ? JSON.stringify(r, null, 2) : showLines(r).join("\n"));
      } catch (err) { fail(err); }
    });

  ci.command("post")
    .description("Post a commit's stored CI state to GitHub now, within this request, when its status is late or missing (exit 0 GitHub took it, 1 it did not or nothing is stored)")
    .argument("<sha>", "The commit (7 or more hex characters)")
    .option("--repo <owner/name>", "Repository (default: this checkout's origin)")
    .option("--json", "Machine-readable output")
    .action(async (sha, opts) => {
      try {
        const repository = repositoryOf(opts.repo);
        const full = sha.length === 40 ? sha : (await apiPost(deps, "/cli/ci/show", { repository, sha }, { read: true, exitOnError: false })).sha;
        if (!full) throw new Error(`No CI recorded on ${sha} in ${repository}.`);
        const r = await apiPost(deps, "/cli/ci/post", { repository, sha: full }, { exitOnError: false });
        const { lines, ok } = postReport(r);
        console.log(opts.json ? JSON.stringify(r, null, 2) : lines.join("\n"));
        if (!ok) process.exit(1);
      } catch (err) { fail(err); }
    });

  ci.command("failures")
    .description("Every red CI pool verdict in a window, each under the cause that made it red (own, flaky, main-red, infra), and the jobs and tests that cost the most reds no change caused")
    .option("--repo <owner/name>", "Repository (default: this checkout's origin)")
    .option("--since <window>", "How far back (7d, 24h, 2w)", "7d")
    .option("--json", "Machine-readable output, every red run with its units")
    .action(async (opts) => {
      try {
        const repository = repositoryOf(opts.repo);
        const since = Date.now() - parseDuration(opts.since);
        // Keyed by verdict: a row updated between two pages is read twice, and the later read stands.
        const runs = new Map<string, CiRunRow>();
        let leases: CiLeaseRow[] = [];
        let cursor: string | null = null;
        for (;;) {
          const r = await apiPost(deps, "/cli/ci/failures", { repository, since: since - BASE_MARGIN_MS, cursor }, { read: true, exitOnError: false });
          for (const run of r.runs as CiRunRow[]) runs.set(`${run.sha}|${run.name}|${run.run_kind}`, run);
          if (!cursor) leases = r.leases ?? [];
          if (r.done) break;
          cursor = r.cursor;
        }
        // Main's order and each change's files come from git; outside a checkout of the repository they are unknown.
        const { history, from } = historyFor(repository, since - BASE_MARGIN_MS);
        const report = failureReport([...runs.values()], leases, history, since);
        if (opts.json) { console.log(JSON.stringify({ repository, history: from, ...report }, null, 2)); return; }
        console.log(failureLines(report, repository).join("\n"));
        if (!from) console.log(`\nNot run from a checkout of ${repository}: main's order is read from start times and no change's files are known, so own and flaky are told apart less well.`);
      } catch (err) { fail(err); }
    });

  ci.command("log")
    .description("Print a runner job's log (the tail codecast kept)")
    .argument("<sha>", "The commit")
    .argument("<job>", "The job name (test, deploy-scripts, ...)")
    .option("--repo <owner/name>", "Repository (default: this checkout's origin)")
    .action(async (sha, job, opts) => {
      try {
        const r = await apiPost(deps, "/cli/ci/log", { repository: repositoryOf(opts.repo), sha, job }, { read: true, exitOnError: false });
        if (!r.url) throw new Error(`The runner recorded no log for ${job} on ${r.sha.slice(0, 12)}.`);
        const res = await fetch(r.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`log download failed: HTTP ${res.status}`);
        process.stdout.write(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())));
      } catch (err) { fail(err); }
    });
}
