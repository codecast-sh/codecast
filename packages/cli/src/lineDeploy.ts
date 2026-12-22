// The line's deploy stage (docs/architecture/deploys.md DP2). Not per
// problem: it sends the project's shipped fixes that no live deploy has
// carried yet, together, through the team's own deploy path
// (`[line.deploy] command` in .codecast/line.toml), and records them on one
// deploy object (dp-N). `cast line deploy` shows what waits and, with --go,
// asks for the deploy and runs it here; `cast line deploy run dp-N` runs a
// deploy the Line page or the line's role asked for (the daemon's
// line_deploy command). Either way the deploy's steps run as the stations
// of the shipped line-deploy graph (DP8): `cast line deploy step` runs one,
// and a failed one comes back to the line through `cast line deploy return`.

import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "./proc.js";
import { noRunnerNote, noRunnerTook, runnerTookAny } from "@codecast/shared/contracts/deploys";
import { deployCauseLine, deployNoteHeadline, deployStepCommand, LINE_DEPLOY_GRAPH, LINE_DEPLOY_STEP_LABELS, LINE_DEPLOY_STEPS, LIVE_NO_RUNNER, SEND_CI_RED, SEND_NOTHING_SENT, type DeployTargetBehind, type LineDeployProfile, type LineDeployStep } from "@codecast/shared/contracts/lineDeploy";
import { resolveCastInvocation } from "./castInvocation.js";
import { behindCommit, stepCheckout } from "./deployAtCommit.js";
import type { ResolvedLineProfile } from "./lineProfile.js";
import { waitForDeployEnd } from "./lineDeployWait.js";
import { formatBehind, productionCurrent } from "./lineDeployBehind.js";
import { groupQueueBySession, splitQueue, targetFromLineDeploy, type DeployTarget, type QueueCommit, type TargetDevPush } from "@codecast/shared/contracts/deployTargets";

export type DeployStageReply = {
  project: { _id: string; short_id: string | null; title: string | null };
  deploy: { command: string | null; target: string | null; trigger: string } | null;
  device_id: string | null;
  root: string | null;
  waiting: Array<{ run_id: string; task_id: string; task_short_id: string | null; task_title: string | null; sha: string; branch: string; at: number; pr_url?: string }>;
  open: { short_id: string; status: string; target: string; created_at: number; steps?: Array<{ id: string; status: string }> } | null;
  /** The role trigger (DP4): the role, whether it may deploy now, why not, today's count. */
  auto?: { role: string; allowed: boolean; reason: string | null; used: number; limit: number | null } | null;
  /** The target against main; absent from a backend older than ct-114502. */
  production?: DeployTargetBehind | null;
};

export type Post = (path: string, body: Record<string, unknown>) => Promise<any>;

/**
 * Model and cloud keys never reach the deploy path: a deploy script has no
 * use for them, and a shell that holds another product's prod key (Union's
 * OpenRouter key) must not hand it to a child.
 */
const SCRUBBED_ENV = /^(OPENROUTER|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|GOOGLE_GENERATIVE_AI|FAL|REPLICATE|XAI|GROQ|MISTRAL|DEEPSEEK|COHERE|PERPLEXITY|ELEVENLABS|AWS)_[A-Z0-9_]*$|^FAL_KEY$/;

/**
 * The env a step's command runs with: the station's, less the keys above and less CODECAST_CWD, which names the
 * directory the deploy was started from. A `cast` command the step runs reads the directory it runs in, as in a
 * person's shell: the step's own, or wherever its script went (publish-flows.sh publishes from the tree it made).
 */
export function deployEnv(base: NodeJS.ProcessEnv, vars: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!SCRUBBED_ENV.test(k) && k !== "CODECAST_CWD") env[k] = v;
  for (const [k, v] of Object.entries(vars)) env[`CAST_DEPLOY_${k.toUpperCase()}`] = v;
  return env;
}

/** `$sha`, `$deploy`, `$actor` and `$version` (what went out, once known) in a step's command, quoted for the shell. */
export function expandDeployCommand(command: string, vars: { sha: string; deploy: string; actor: string; version?: string }): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return command.replace(/\$(sha|deploy|actor|version)\b/g, (_, k: keyof typeof vars) => q(vars[k] ?? ""));
}

/** The default branch's head on origin, after a fetch: what a deploy of main puts out. */
export function originHead(root: string): { sha: string | null; branch: string } {
  const head = spawnSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: root, encoding: "utf-8" });
  const branch = head.status === 0 ? String(head.stdout).trim().replace(/^origin\//, "") : "main";
  spawnSync("git", ["fetch", "--quiet", "origin", branch], { cwd: root, encoding: "utf-8", timeout: 60_000 });
  const sha = spawnSync("git", ["rev-parse", `origin/${branch}`], { cwd: root, encoding: "utf-8" });
  return { sha: sha.status === 0 ? String(sha.stdout).trim() : null, branch };
}

/**
 * The commit `cast deploy --sha` names, in full, when it is on origin's default branch (fetched by originHead): a
 * deploy makes only a commit of the default branch live. An error in words otherwise.
 */
export function pinnedSha(root: string, named: string, branch: string): { sha: string } | { error: string } {
  const full = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${named}^{commit}`], { cwd: root, encoding: "utf-8" });
  const sha = full.status === 0 ? String(full.stdout).trim() : "";
  if (!sha) return { error: `${named} is not a commit in this checkout: fetch it, or name it by a longer sha` };
  const on = spawnSync("git", ["merge-base", "--is-ancestor", sha, `origin/${branch}`], { cwd: root, encoding: "utf-8" });
  if (on.status !== 0) return { error: `${sha.slice(0, 10)} is not on origin/${branch}: a deploy makes a commit of the default branch live, so land it there first` };
  return { sha };
}

/** The stage in words, for `cast line deploy`. */
export function formatStage(s: DeployStageReply): string {
  const out: string[] = [];
  const name = s.project.title ?? s.project.short_id ?? s.project._id;
  if (!s.deploy?.command) out.push(`${name}: no deploy stage. Add [line.deploy] command to .codecast/line.toml and publish it (cast line profile --publish).`);
  else out.push(`${name}: deploys to ${s.deploy.target ?? "(no target named)"} with: ${s.deploy.command}`);
  if (s.auto) out.push(`@${s.auto.role} sends what waits${s.auto.limit !== null ? ` (${s.auto.used} of ${s.auto.limit} today)` : ""}${s.auto.allowed ? "." : `, but waits: ${s.auto.reason}.`}`);
  if (s.open) out.push(`${s.open.short_id} is ${s.open.status === "requested" ? "waiting for its machine" : "going out"} to ${s.open.target}.${s.open.steps?.length ? ` ${formatSteps(s.open.steps)}` : ""}`);
  out.push(...formatBehind(s.production));
  if (!s.waiting.length) out.push(productionCurrent(s.production) ? "Nothing is waiting to go out: every shipped fix is live." : "No shipped fix is waiting to go out.");
  else {
    out.push(`${s.waiting.length} shipped fix${s.waiting.length === 1 ? "" : "es"} waiting to go out:`);
    for (const w of s.waiting) out.push(`  ${w.task_short_id ?? w.task_id}  ${w.sha.slice(0, 10)}  ${w.task_title ?? ""}`);
    if (s.deploy?.command && !s.open) out.push("", "Send them: cast line deploy --go");
  }
  return out.join("\n");
}

/** A deploy's steps as its run's stations stand (DP8): `CI done · Send done · Gate failed`. */
export function formatSteps(steps: Array<{ id: string; status: string }>): string {
  const word: Record<string, string> = { completed: "done", running: "running", failed: "failed", pending: "waiting" };
  return steps.map((s) => `${s.id === "returned" ? "Back to the line" : LINE_DEPLOY_STEP_LABELS[s.id as LineDeployStep] ?? s.id} ${word[s.status] ?? s.status}`).join(" · ");
}

/** One deploy in words, for `cast line deploy show`. */
export function formatDeploy(d: any): string {
  const when = (t: number | null) => (t ? new Date(t).toLocaleString() : "-");
  const out = [
    `${d.short_id}  ${d.target}${d.sha ? ` ${String(d.sha).slice(0, 10)}` : ""}  ${d.status}`,
  ];
  // Why it did not go live, in the cause line the Deploys page leads with (its note's stop and cause, past warnings and
  // progress output), for a deploy that failed, was cancelled, or went back to the line.
  const stopped = d.status === "failed" || d.status === "cancelled" || d.steps?.some((s: { id: string }) => s.id === "returned");
  const cause = stopped ? deployNoteHeadline(d.note) : null;
  if (cause) out.push(cause);
  out.push(
    `${d.live_at ? `went live ${when(d.live_at)} · ` : ""}${d.trigger === "schedule" ? `sent auto, as ${d.started_by?.name ?? d.source}` : `started by ${d.started_by?.name ?? d.source} (${d.trigger})`} · reported by ${d.source}${d.url ? ` · ${d.url}` : ""}`,
  );
  // A line deploy's machine is the one whose daemon claimed it (ct-112105); a push's is the one it was pushed from.
  if (d.source === "line" && d.machine && !d.pushed_via && !d.dirty) out.push(`run on ${d.machine}`);
  else if (d.pushed_via || d.machine || d.dirty) {
    const from = [d.pushed_via ? `pushed by ${d.pushed_via}` : "pushed", d.machine ? `on ${d.machine}` : null].filter(Boolean).join(" ");
    out.push(`${from}${d.dirty ? ` · ${d.dirty} uncommitted file${d.dirty === 1 ? "" : "s"} went out with ${String(d.sha ?? "").slice(0, 7)}` : ""}`);
  }
  if (d.steps?.length) out.push(formatSteps(d.steps));
  // What its runner printed last, kept when it exited non-zero (deploys.report's exit report).
  if (d.output_tail) out.push("", "runner output, last lines", ...String(d.output_tail).replace(/\n$/, "").split("\n").slice(-40).map((l: string) => `  | ${l}`));
  // What the push put on the surface and took off it, by name (prod-diff).
  for (const [label, names] of [["added", d.adds], ["dropped", d.drops]] as const) {
    if (!names?.length) continue;
    out.push("", `${label} ${names.length}`, ...names.slice(0, 20).map((n: string) => `  ${n}`));
    if (names.length > 20) out.push(`  … and ${names.length - 20} more`);
  }
  // The line's fixes it carried, when it carried any: a deploy from outside the line carries none, which says nothing.
  if (d.carries?.length) out.push("", `carried ${d.carries.length}`);
  for (const c of d.carries ?? []) {
    const p = d.after?.problems?.find((x: any) => x.task_id === c.task_id);
    out.push(`  ${c.task_short_id ?? c.task_id}  ${c.how}${c.decision_short_id ? ` · ${c.decision_short_id}` : ""}${p ? ` · ${p.findings} after${p.reopened ? ", reopened" : ""}` : ""}  ${c.task_title ?? ""}`);
  }
  if (d.after?.errors?.length) {
    out.push("", `errors in its window ${d.after.errors.length}`);
    for (const e of d.after.errors) out.push(`  ${e.kind === "new" ? "new " : "back"}  ${e.short_id}  ${e.title}`);
  }
  // Its commits are the ones after the deploy before it that touch the target (convex deployTargets.ts), so the sha it
  // sent (main's head) need not be one of them: the line names the range they came from.
  const range = d.previous_sha && d.sha ? ` in ${String(d.previous_sha).slice(0, 7)}..${String(d.sha).slice(0, 7)}` : "";
  if (d.commits?.length) out.push("", `${d.commits.length} commit${d.commits.length === 1 ? "" : "s"}${range} touch${d.commits.length === 1 ? "es" : ""} ${d.target}`, ...d.commits.slice(0, 20).map((c: any) => `  ${String(c.sha).slice(0, 7)}  ${c.subject}`));
  return out.join("\n");
}

/**
 * Run a deploy's steps (deploys.md DP8): the shipped line-deploy graph, as a
 * workflow run of its own in the checkout, so the runner keeps each
 * station's state, timeout and resume. Returns the run's exit code.
 */
export function runDeployGraph(deploy: string, root: string): number {
  const { cmd, prefixArgs } = resolveCastInvocation();
  const ran = spawnSync(cmd, [...prefixArgs, "workflow", "run", LINE_DEPLOY_GRAPH, "--goal", deploy], { cwd: root, stdio: "inherit", env: { ...process.env, CODECAST_CWD: root } });
  return ran.status ?? 1;
}

/** The same, side by side with other deploys: each line of the run's output goes to `onLine`. */
export function runDeployGraphAsync(deploy: string, root: string, onLine: (line: string) => void): Promise<number> {
  const { cmd, prefixArgs } = resolveCastInvocation();
  return new Promise((resolve) => {
    const child = spawn(cmd, [...prefixArgs, "workflow", "run", LINE_DEPLOY_GRAPH, "--goal", deploy], { cwd: root, env: { ...process.env, CODECAST_CWD: root }, stdio: ["ignore", "pipe", "pipe"] });
    let partial = "";
    const feed = (b: Buffer) => {
      const lines = (partial + String(b)).split("\n");
      partial = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) onLine(l);
    };
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("close", (code) => { if (partial.trim()) onLine(partial); resolve(code ?? 1); });
    child.on("error", (err) => { onLine(err.message); resolve(1); });
  });
}

/** Given `onChild`, the command runs in a process group of its own, handed over so a stop can end the whole group
 *  before the tree it runs in goes (deployAtCommit.ts). */
function shellExec(command: string, env: NodeJS.ProcessEnv, cwd: string, onData: (chunk: string) => void, onChild?: (child: ChildProcess) => void): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"], ...(onChild ? { detached: true } : {}) });
    onChild?.(child);
    child.stdout.on("data", (b) => onData(String(b)));
    child.stderr.on("data", (b) => onData(String(b)));
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", (err) => { onData(`${err.message}\n`); resolve(1); });
  });
}

// ── a deploy's steps as stations (deploys.md DP8, DP9) ───────────────────────

export type DeployRead = (ref: string) => Promise<any>;

/** The waits between offers of a send's `sent` report: it ran its command, so a failure holds its commit (deployRan). */
const SENT_REPORT_WAITS_MS = [2_000, 8_000, 30_000];

/**
 * One step of a deploy, run by its station in the line-deploy graph. The
 * first step fixes the deploy's sha (the default branch's head on origin)
 * and names the run on the deploy; every step after reads that sha back, so
 * all of them judge the same commit. A step the profile leaves out passes
 * with a note. The send step's output names the deploy path's run (a GitHub
 * Actions url), which the gate and rollout steps follow.
 */
export async function runDeployStep(opts: {
  step: LineDeployStep;
  deploy: string;
  root: string;
  profile: Partial<LineDeployProfile> | null | undefined;
  runId?: string;
  read: DeployRead;
  post: Post;
  log?: (line: string) => void;
  exec?: (cmd: string, env: NodeJS.ProcessEnv, cwd: string, onData: (chunk: string) => void, onChild?: (child: ChildProcess) => void) => Promise<number>;
  head?: (root: string) => { sha: string | null; branch: string };
  /** Where the step runs (stepCheckout). */
  checkout?: typeof stepCheckout;
  /** A post whose failure must not end the step (the send's waiting line); else `post`. */
  report?: Post;
  /** How the send waits between offers of its `sent` report (tests pass a fake). */
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ code: number; note: string | null }> {
  const log = opts.log ?? ((l) => process.stdout.write(l));
  const d = await opts.read(opts.deploy);
  if (!d) return { code: 1, note: `No deploy ${opts.deploy} you can read` };
  // Finish follows a live deploy, so it alone runs on one; every other step has nothing left to do there.
  if (d.status === "cancelled" || (d.status === "live" && opts.step !== "finish")) {
    log(`${opts.deploy} is already ${d.status}; ${LINE_DEPLOY_STEP_LABELS[opts.step]} has nothing to do\n`);
    return { code: 0, note: null };
  }
  let sha: string | null = d.sha ?? null;
  if (!sha) sha = (opts.head ?? originHead)(opts.root).sha;
  if (!sha) return { code: 1, note: "Could not read the default branch's head on origin" };
  // Running, with the sha and the run, said once; a report never moves a deploy backwards.
  if (d.status === "requested" || !d.sha || (opts.runId && !d.run_id)) {
    // waits_honored: this CLI waits for a rollback's waits_for (below), so the server lets its rollback start.
    await opts.post("/cli/line/deploy/report", { deploy: opts.deploy, status: "running", sha, waits_honored: true, ...(opts.runId ? { run_id: opts.runId } : {}) });
  }
  const command = deployStepCommand(opts.profile, opts.step);
  // Live passed, so the target runs the deploy: say so before Finish, which a failure then only notes.
  if (opts.step === "finish" && command && d.status !== "live") await opts.post("/cli/line/deploy/report", { deploy: opts.deploy, status: "live", sha });
  if (!command) {
    const note = `No ${opts.step === "send" ? "command" : opts.step} in [line.deploy]: ${LINE_DEPLOY_STEP_LABELS[opts.step]} passes.`;
    log(`${note}\n`);
    return { code: 0, note };
  }
  const actor = d.started_by?.name ?? "cast";
  let tail = "";
  // The whole output, as far back as a cause line can sit under a tool's warnings (deployCauseLine).
  let all = "";
  // A send that waits (on a release in flight, on CI), or a Live that waits (on a GitHub runner), says so on the deploy,
  // so whoever waits on it reads why.
  let waitingSaid = "";
  // The path's run page, named on the deploy the moment the send prints it: a run stopped while the send still waits
  // (a release script polling after `gh workflow run`) leaves the deploy open for that Actions run's own marker.
  const runUrl = (text: string) => text.match(/https:\/\/github\.com\/[^\s]+\/actions\/runs\/\d+/)?.[0];
  let urlSaid = d.url ?? "";
  const sayUrl = (url: string | undefined) => {
    if (!url || url === urlSaid) return null;
    urlSaid = url;
    return opts.post("/cli/line/deploy/report", { deploy: opts.deploy, status: "running", url });
  };
  let urlReport: Promise<unknown> | null = null;
  const onData = (chunk: string) => {
    log(chunk);
    tail = (tail + chunk).slice(-4000);
    all = (all + chunk).slice(-256_000);
    if (opts.step !== "send" && opts.step !== "live") return;
    const said = opts.step === "send" ? sayUrl(runUrl(tail)) : null;
    if (said) urlReport = said.catch(() => { urlSaid = d.url ?? ""; });
    // The newest waiting line, or once the send moves on, the line it moved on with, so the note never says it still waits.
    const isWaiting = (l: string) => /^waiting for\b/i.test(l);
    let line = waitingSaid;
    for (const l of chunk.split("\n").map((x) => x.trim()).filter(Boolean)) if (isWaiting(l) || isWaiting(line)) line = l;
    if (line !== waitingSaid) {
      waitingSaid = line;
      void (opts.report ?? opts.post)("/cli/line/deploy/report", { deploy: opts.deploy, status: "running", note: line.slice(0, 400) }).catch(() => {});
    }
  };
  // A rollback that queued behind a deploy already sending (waits_for) runs its command only once that deploy ended, so
  // the deploy cannot go live after it.
  if (opts.step === "send" && d.waits_for) {
    const ended = await waitForDeployEnd({ deploy: d.waits_for, read: opts.read, sleep: opts.sleep, say: (line) => {
      log(`${line}\n`);
      void (opts.report ?? opts.post)("/cli/line/deploy/report", { deploy: opts.deploy, status: "running", note: line.slice(0, 400) }).catch(() => {});
    } });
    if (!ended.ok) return { code: 1, note: ended.why };
  }
  // Said before the command runs: a deploy entering a step under a standing pause comes back cancelled and stops here.
  if (opts.step === "send" || opts.step === "gate" || opts.step === "rollout") {
    const entered = await opts.post("/cli/line/deploy/report", { deploy: opts.deploy, status: "running", entering: opts.step });
    if (entered?.status === "cancelled") {
      log(`${opts.deploy} was cancelled by the pause; ${LINE_DEPLOY_STEP_LABELS[opts.step]} does not run\n`);
      return { code: 0, note: null };
    }
  }
  // What went out is named by the time Finish runs (a release's latest.json version); read it fresh.
  const version = opts.step === "finish" ? ((await opts.read(opts.deploy))?.version ?? d.version ?? "") : (d.version ?? "");
  if (opts.step === "finish" && /\$version\b/.test(command) && !version) return { code: 1, note: `${opts.deploy} went live with no version recorded, so "${command}" has nothing to name` };
  const env = deployEnv(process.env, { sha, id: opts.deploy, actor, ...(d.url ? { url: d.url } : {}), ...(version ? { version } : {}) });
  // A checkout whose HEAD does not hold the deploy's commit on the default branch runs the step in the target's kept
  // worktree at that commit (deployAtCommit.ts).
  const at = await (opts.checkout ?? stepCheckout)(opts.root, sha, command, { target: d.target, log });
  if ("error" in at) return { code: 1, note: at.error };
  if (at.said) log(`${at.said}\n`);
  let code: number;
  try {
    code = await (opts.exec ?? shellExec)(expandDeployCommand(command, { sha, deploy: opts.deploy, actor, version }), env, at.cwd, onData, at.onChild);
  } finally {
    await at.release();
  }
  // Named by now so the steps after can follow it; a report that failed while the send ran is sent again here.
  await urlReport;
  await sayUrl(runUrl(tail));
  // The command ran to its exit, so the deploy tried its commit: a failure from here holds that commit back from the
  // automatic deploys, where one that never got this far (a busy machine, a runner that died) holds nothing.
  // Lost, it would make a deploy that tried its commit read as one that never ran, so it is offered a few times. A send
  // that exits SEND_NOTHING_SENT said it gave up before it sent anything, so it holds nothing either.
  if (opts.step === "send" && code !== SEND_NOTHING_SENT) {
    for (const wait of [...SENT_REPORT_WAITS_MS, null]) {
      const ok = await (opts.report ?? opts.post)("/cli/line/deploy/report", { deploy: opts.deploy, status: "running", sent: true }).then(() => true, () => false);
      if (ok || wait === null) break;
      await (opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(wait);
    }
  }
  if (code === 0) return { code, note: null };
  const cause = deployCauseLine(all);
  return { code, note: `exited ${code}${cause ? `: ${cause}` : ""}\n${tail.slice(-1500)}` };
}

/** The watch station: the deploy is live, and its shipped fixes are watched from now (LE12). */
export async function watchDeploy(opts: { deploy: string; watchDays: number; read: DeployRead; post: Post }): Promise<string> {
  const d = await opts.read(opts.deploy);
  if (!d) throw new Error(`No deploy ${opts.deploy} you can read`);
  // A deploy a newer one carried stays closed: reporting it live would make its older commit the live one.
  if (d.status === "cancelled" && d.superseded_by) return `${opts.deploy} is carried by ${d.superseded_by}; its fixes are watched with that deploy`;
  await opts.post("/cli/line/deploy/report", { deploy: opts.deploy, status: "live", ...(d.sha ? { sha: d.sha } : {}), watch_days: opts.watchDays });
  return `${opts.deploy} is live${d.sha ? ` at ${String(d.sha).slice(0, 10)}` : ""}; ${(n => `${n} fix${n === 1 ? " is" : "es are"}`)(d.carries?.length ?? 0)} watched for ${opts.watchDays} days from now`;
}

/** The station that failed in a deploy run: the last failed step before Returned. */
export function failedStep(nodeStatuses: Array<{ node_id: string; status: string }> | null | undefined): LineDeployStep | null {
  const steps = new Set<string>(LINE_DEPLOY_STEPS);
  const failed = (nodeStatuses ?? []).filter((n) => n.status === "failed" && steps.has(n.node_id));
  return (failed[failed.length - 1]?.node_id as LineDeployStep) ?? null;
}

/** The finding a failed step files (DP9): one problem per project, target and step, whatever the deploy. */
export function deployFailureSignal(d: any, step: LineDeployStep | null, note: string | null): Record<string, unknown> {
  const label = step ? LINE_DEPLOY_STEP_LABELS[step] : "a step";
  const project = d.project_id ?? "workspace";
  const carried = (d.carries ?? []).map((c: any) => `- ${c.task_short_id ?? c.task_id} ${c.task_title ?? ""}`.trimEnd());
  return {
    source: "deploy",
    kind: "regression",
    fingerprint: `deploy:${project}:${d.target}:${step ?? "step"}`,
    issue: true,
    title: `Deploy to ${d.target} stopped at ${label}`,
    detail_md: [
      `${d.short_id}${d.sha ? ` at ${String(d.sha).slice(0, 10)}` : ""} stopped at ${label}, so its fixes did not go live and wait for the next deploy.`,
      ...(d.url ? [`Run: ${d.url}`] : []),
      ...(carried.length ? ["", "It carried:", ...carried] : []),
      ...(note ? ["", "What the step said:", "```", note.trim().slice(-1500), "```"] : []),
    ].join("\n"),
    ...(d.url ? { evidence_url: d.url } : {}),
    subject: `deploy:${d.target}:${step ?? "step"}`,
    ...(d.project_id ? { project: d.project_id } : {}),
    // Filed where the deploy itself is readable. Without it the server files by the runner's folder or session, which
    // a deploy run has neither of, and a team's failure lands in the runner's personal workspace (ct-112276).
    ...deployWorkspaceScope(d.workspace),
  };
}

/** A deploy's access key as signal scope: `team:<id>` files in that team, `user:<id>` privately; anything else names nothing. */
export function deployWorkspaceScope(key: unknown): { workspace: "team"; team_id: string } | { workspace: "personal" } | Record<string, never> {
  if (typeof key !== "string") return {};
  if (key.startsWith("team:") && key.length > 5) return { workspace: "team", team_id: key.slice(5) };
  if (key.startsWith("user:")) return { workspace: "personal" };
  return {};
}

/** The Returned station: the deploy failed at a step, and that failure comes back to the line as work. */
export async function returnDeploy(opts: { deploy: string; runId?: string; note?: string; scope?: Record<string, unknown>; read: DeployRead; readRun: (id: string) => Promise<any>; post: Post }): Promise<{ step: LineDeployStep | null; signal: any; movedTo?: string }> {
  const d = await opts.read(opts.deploy);
  if (!d) throw new Error(`No deploy ${opts.deploy} you can read`);
  const run = opts.runId ? await opts.readRun(opts.runId).catch(() => null) : null;
  const step = failedStep(run?.run?.node_statuses ?? run?.node_statuses);
  const note = opts.note?.trim() || null;
  const label = step ? LINE_DEPLOY_STEP_LABELS[step] : "a step";
  // The headline names the cause: the step's own `exited N: <cause>` (runDeployStep, read from its whole output), else
  // the cause line of what reached here. The log stays under it.
  const own = note?.split("\n").map((l) => l.trim().match(/^exited \d+: (.+)$/)?.[1]).filter(Boolean).pop();
  const cause = own ?? deployCauseLine(note);
  const exited = (code: number) => !!note?.split("\n").some((l) => l.trim().startsWith(`exited ${code}:`));
  // No GitHub runner took the deploy's run: it tried nothing, so its commit is sent again and nothing is filed.
  const noRunner = step === "live" && exited(LIVE_NO_RUNNER);
  const reported = await opts.post("/cli/line/deploy/report", { deploy: opts.deploy, status: "failed", ...(noRunner ? { no_runner: true } : {}), note: `Stopped at ${label}${cause ? `: ${cause}` : "."}${note ? `\n${note.slice(-1500)}` : ""}` });
  // The server gave a Send this machine could not take to another machine: nothing failed, so nothing is filed.
  if (reported?.moved_to) return { step, signal: null, movedTo: reported.moved_to };
  // A send stopped by its commit's red CI: CI already reports that red, and a deploy regression would repeat it.
  if (noRunner || (step === "send" && exited(SEND_CI_RED))) return { step, signal: null };
  const filed = deployFailureSignal(d, step, note);
  // A deploy that names its own workspace is filed there alone: the runner's default team never rides along.
  const { workspace: _w, team_id: _t, ...scope } = opts.scope ?? {};
  const signal = await opts.post("/cli/signal/add", { ...("workspace" in filed ? scope : (opts.scope ?? {})), ...filed });
  return { step, signal };
}

/** The deploy path's GitHub Actions run named in a url: its repository and id. */
export function actionsRunOf(url: string | null | undefined): { repo: string; id: string } | null {
  const m = (url ?? "").match(/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/(\d+)/);
  return m ? { repo: m[1], id: m[2] } : null;
}

const JOB_PASSED = new Set(["success", "neutral"]);

export type GhJob = { name: string; status: string; conclusion: string | null; databaseId?: number; url?: string };

/**
 * Where the named jobs of a run stand: all passed, one failed, or still going. A job the workflow skipped (its `if:`
 * said no) passes and says "skipped by the workflow", unless the run failed: then it was skipped because a job it
 * needs failed, and it fails. Which of the two it was is known only once the run ends, so until then a skipped job
 * waits. A cancelled one fails: the step it stands for did not happen.
 */
export function jobsVerdict(jobs: GhJob[], names: string[], runDone: boolean, runConclusion?: string | null): { state: "passed" | "failed" | "waiting"; detail: string } {
  const picked = names.map((n) => ({ name: n, job: jobs.find((j) => j.name === n || j.name.startsWith(`${n} `) || j.name.startsWith(`${n} /`)) }));
  const skippedByFailure = picked.find((p) => p.job?.status === "completed" && p.job.conclusion === "skipped" && runDone && runConclusion && runConclusion !== "success");
  if (skippedByFailure) return { state: "failed", detail: `${skippedByFailure.name} was skipped: the run ended ${runConclusion}, so a job it needs did not pass` };
  const failed = picked.find((p) => p.job && p.job.status === "completed" && p.job.conclusion !== "skipped" && !JOB_PASSED.has(p.job.conclusion ?? ""));
  const skippedEarly = picked.find((p) => p.job?.status === "completed" && p.job.conclusion === "skipped" && !runDone);
  if (failed) return { state: "failed", detail: `${failed.name} ended ${failed.job!.conclusion}${failed.job!.url ? ` (${failed.job!.url})` : ""}` };
  const missing = picked.filter((p) => !p.job);
  if (missing.length && runDone) return { state: "failed", detail: `the run finished with no job named ${missing.map((p) => p.name).join(", ")}` };
  if (missing.length || skippedEarly || picked.some((p) => p.job!.status !== "completed")) return { state: "waiting", detail: picked.map((p) => `${p.name}: ${p.job ? p.job.conclusion ?? p.job.status : "not started"}`).join(", ") };
  return { state: "passed", detail: picked.map((p) => `${p.name}: ${p.job!.conclusion === "skipped" ? "skipped by the workflow" : p.job!.conclusion}`).join(", ") };
}

/**
 * `cast line deploy follow --jobs a,b`: wait for jobs of the deploy path's
 * run (CAST_DEPLOY_URL, set by the step) and exit 0 when they pass, 1 when
 * one fails, with its failed log's tail. For a deploy path that runs its
 * own gate and rollout as jobs of one run (Union's deploy.yml), this is how
 * those jobs become the line's gate and rollout stations.
 */
export async function followJobs(opts: {
  url: string | null | undefined;
  jobs: string[];
  gh?: (args: string[]) => { code: number; out: string };
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  pollMs?: number;
  maxPolls?: number;
}): Promise<number> {
  const log = opts.log ?? ((l) => console.log(l));
  const run = actionsRunOf(opts.url);
  if (!run) { log("No GitHub Actions run is named on this deploy: the send step prints its url, or this path has no run to follow"); return 1; }
  const gh = opts.gh ?? ghCli;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let last = "";
  for (let i = 0; i < (opts.maxPolls ?? Number.POSITIVE_INFINITY); i++) {
    const r = gh(["run", "view", run.id, "--repo", run.repo, "--json", "status,conclusion,jobs"]);
    if (r.code === 0) {
      const view = JSON.parse(r.out);
      const v = jobsVerdict(view.jobs ?? [], opts.jobs, view.status === "completed", view.conclusion);
      if (v.detail !== last) { log(v.detail); last = v.detail; }
      if (v.state === "passed") return 0;
      if (v.state === "failed") {
        const job = (view.jobs ?? []).find((j: GhJob) => j.status === "completed" && opts.jobs.some((n) => j.name === n || j.name.startsWith(`${n} `)) && !JOB_PASSED.has(j.conclusion ?? ""));
        if (job?.databaseId) {
          const logs = gh(["run", "view", run.id, "--repo", run.repo, "--log-failed", "--job", String(job.databaseId)]);
          if (logs.code === 0) log(logs.out.split("\n").slice(-40).join("\n"));
        }
        return 1;
      }
    } else if (i === 0) log(`gh run view ${run.id} failed: ${r.out.trim().slice(0, 300)}`);
    await sleep(opts.pollMs ?? 20_000);
  }
  log(`still waiting: ${last}`);
  return 1;
}

/**
 * `cast line deploy ci`: wait for CI's verdict on the deploy sha
 * (CAST_DEPLOY_SHA): the newest finished run of the named workflow on that
 * commit, or with no workflow named, every check run on it. Green exits 0;
 * red exits 1 with its url; no verdict within the wait exits 1.
 */
export async function waitForCi(opts: {
  sha: string;
  workflow?: string;
  repo?: string;
  gh?: (args: string[]) => { code: number; out: string };
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  pollMs?: number;
  maxPolls?: number;
}): Promise<number> {
  const log = opts.log ?? ((l) => console.log(l));
  const gh = opts.gh ?? ghCli;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const repo = opts.repo ?? gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]).out.trim();
  if (!repo) { log("Could not tell which GitHub repository this checkout is"); return 1; }
  let last = "";
  const polls = opts.maxPolls ?? 120;
  for (let i = 0; i < polls; i++) {
    const verdict = opts.workflow ? workflowVerdict(gh, repo, opts.workflow, opts.sha) : checksVerdict(gh, repo, opts.sha);
    if (verdict.detail !== last) { log(verdict.detail); last = verdict.detail; }
    if (verdict.state === "passed") return 0;
    if (verdict.state === "failed") return 1;
    await sleep(opts.pollMs ?? 30_000);
  }
  log(`CI reached no verdict on ${opts.sha.slice(0, 10)}: ${last}`);
  return 1;
}

function workflowVerdict(gh: (a: string[]) => { code: number; out: string }, repo: string, workflow: string, sha: string): { state: "passed" | "failed" | "waiting"; detail: string } {
  const r = gh(["run", "list", "--repo", repo, "--workflow", workflow, "--commit", sha, "--limit", "20", "--json", "status,conclusion,url,startedAt,attempt"]);
  if (r.code !== 0) return { state: "waiting", detail: `gh run list failed: ${r.out.trim().slice(0, 200)}` };
  const runs: Array<{ status: string; conclusion: string | null; url: string; startedAt: string; attempt?: number }> = JSON.parse(r.out || "[]");
  // A rerun in flight is the run's newest attempt: an older green attempt does not outrank it.
  if (runs.some((x) => x.status !== "completed" && (x.attempt ?? 1) > 1)) return { state: "waiting", detail: `${workflow} on ${sha.slice(0, 10)} is being re-run` };
  const done = runs.filter((x) => x.status === "completed").sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const newest = done[done.length - 1];
  if (newest?.conclusion === "success") return { state: "passed", detail: `${workflow} is green on ${sha.slice(0, 10)}: ${newest.url}` };
  if (newest && !runs.some((x) => x.status !== "completed")) return { state: "failed", detail: `${workflow} ended ${newest.conclusion} on ${sha.slice(0, 10)}: ${newest.url}` };
  return { state: "waiting", detail: `${workflow} has no verdict on ${sha.slice(0, 10)} yet` };
}

function checksVerdict(gh: (a: string[]) => { code: number; out: string }, repo: string, sha: string): { state: "passed" | "failed" | "waiting"; detail: string } {
  const r = gh(["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, "--jq", "[.check_runs[] | {name, status, conclusion, html_url}]"]);
  if (r.code !== 0) return { state: "waiting", detail: `gh api failed: ${r.out.trim().slice(0, 200)}` };
  const checks: Array<{ name: string; status: string; conclusion: string | null; html_url: string }> = JSON.parse(r.out || "[]");
  if (!checks.length) return { state: "waiting", detail: `no checks on ${sha.slice(0, 10)} yet` };
  const red = checks.find((x) => x.status === "completed" && !["success", "skipped", "neutral"].includes(x.conclusion ?? ""));
  if (red) return { state: "failed", detail: `${red.name} ended ${red.conclusion} on ${sha.slice(0, 10)}: ${red.html_url}` };
  const going = checks.filter((x) => x.status !== "completed");
  if (going.length) return { state: "waiting", detail: `${going.length} of ${checks.length} checks still running on ${sha.slice(0, 10)}` };
  return { state: "passed", detail: `${checks.length} checks green on ${sha.slice(0, 10)}` };
}

function ghCli(args: string[]): { code: number; out: string } {
  const r = spawnSync("gh", args, { encoding: "utf-8", timeout: 60_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.status === 0 ? "" : r.stderr ?? ""}` };
}

// ── any deploy target (deploys.md DP10 to DP13) ──────────────────────────────

/**
 * The line's deploy sends a target .codecast/deploy.toml declares (deploys.md DP10) when `[line.deploy] target`
 * names one: that file holds the command, so the line runs the target's. A `[line.deploy] command` beside it is a
 * copy for CLIs that read only line.toml, and a copy that drifted from the target is a warning. Every reader of the
 * line's deploy goes through loadLineDeployProfile.
 */
export async function withDeclaredTarget(r: ResolvedLineProfile): Promise<ResolvedLineProfile> {
  const deploy = r.profile.deploy;
  if (!deploy?.target || !r.root) return r;
  // Loaded here, not by lineProfile.ts: the daemon reads profiles and stays off the deploy files' graph.
  const { DEPLOY_TARGETS_REL_PATH, readDeployTargets } = await import("./workspace/deployTargetsFile.js");
  const { MANIFEST_REL_PATH, parseManifest } = await import("./workspace/manifest.js");
  let target: DeployTarget | undefined;
  try {
    const manifest = path.join(r.root, MANIFEST_REL_PATH);
    const steps = fs.existsSync(manifest) ? parseManifest(manifest)?.ship?.deploy ?? [] : [];
    target = readDeployTargets(r.root, steps).find((t) => t.name === deploy.target);
  } catch {
    // An unreadable deploy.toml leaves line.toml's own command; `cast line deploy targets` says what is wrong.
    return r;
  }
  if (!target?.command) return r;
  const warnings = deploy.command && deploy.command !== target.command
    ? [...r.warnings, `[line.deploy] command differs from target "${target.name}" in ${DEPLOY_TARGETS_REL_PATH}, which the line sends: ${target.command}`]
    : r.warnings;
  return { ...r, warnings, profile: { ...r.profile, deploy: { ...deploy, command: target.command } }, sources: { ...r.sources, "deploy.command": "file" } };
}

/** The checkout's line profile with its deploy resolved against .codecast/deploy.toml (withDeclaredTarget). */
export async function loadLineDeployProfile(cwd?: string): Promise<ResolvedLineProfile> {
  const { loadLineProfile } = await import("./lineProfile.js");
  return withDeclaredTarget(loadLineProfile(cwd));
}

/** This checkout's deploy targets: the [[target]] tables of .codecast/deploy.toml, then the line profile's [line.deploy]. */
export function targetsOf(read: { declared: () => DeployTarget[]; line: () => { command?: string | null; target?: string | null } | null | undefined }): DeployTarget[] {
  const out = [...read.declared()];
  const line = targetFromLineDeploy(read.line());
  if (line && !out.some((t) => t.name === line.name)) out.push(line);
  return out;
}

/** The checkout's targets, read from its files. */
export async function checkoutTargets(root: string): Promise<DeployTarget[]> {
  const { shipSpec } = await import("./land/shipCheckout.js");
  const { loadLineProfile } = await import("./lineProfile.js");
  const { readDeployTargets } = await import("./workspace/deployTargetsFile.js");
  return targetsOf({ declared: () => readDeployTargets(root, shipSpec(root).deploy), line: () => { try { return loadLineProfile(root).profile.deploy; } catch { return null; } } });
}

/**
 * The targets a commit declares, and its line profile's [line.deploy], read from git rather than any working tree: a
 * shared checkout's files can be behind, ahead of, or edited past the commit a run landed.
 */
export async function commitTargets(root: string, sha: string): Promise<{ targets: DeployTarget[]; line: ResolvedLineProfile["profile"]["deploy"] | null }> {
  const { gitTry } = await import("./wipSnapshot.js");
  const { DEFAULT_SHIP } = await import("./land/shipCheckout.js");
  const { MANIFEST_REL_PATH, parseManifestText } = await import("./workspace/manifest.js");
  const { DEPLOY_TARGETS_REL_PATH, parseDeployTargetsText } = await import("./workspace/deployTargetsFile.js");
  const { LINE_PROFILE_REL_PATH, parseLineProfileText, resolveLineProfile } = await import("./lineProfile.js");
  const at = (rel: string) => gitTry(root, ["show", `${sha}:${rel}`]);
  const [manifest, deploy, profile] = await Promise.all([at(MANIFEST_REL_PATH), at(DEPLOY_TARGETS_REL_PATH), at(LINE_PROFILE_REL_PATH)]);
  const steps = manifest ? parseManifestText(manifest, MANIFEST_REL_PATH).ship?.deploy ?? DEFAULT_SHIP.deploy : DEFAULT_SHIP.deploy;
  const line = (() => { try { return profile ? resolveLineProfile(parseLineProfileText(profile, LINE_PROFILE_REL_PATH).values, { root }).profile.deploy : null; } catch { return null; } })();
  const targets = targetsOf({ declared: () => (deploy ? parseDeployTargetsText(deploy, steps, DEPLOY_TARGETS_REL_PATH).map((e) => e.target) : []), line: () => line });
  return { targets, line };
}

/**
 * The step commands a deploy of a target runs (DP13): the send is its command (its rollback for a rollback), and a
 * target codecast reads from elsewhere (GitHub, a release's latest.json) has a live step that waits until that
 * reader records the deploy's sha, and, for a deploy that names a GitHub run, until that run ends (awaitLive). The
 * target's `deadline` is how long that run may wait for a runner.
 */
export function targetDeployProfile(t: DeployTarget, action: "deploy" | "redeploy" | "rollback"): Partial<LineDeployProfile> {
  const command = action === "rollback" ? t.rollback ?? null : t.command ?? null;
  return {
    command,
    target: t.name,
    trigger: "person",
    // A workflow is a bare file name (DEPLOY_WORKFLOW_RE), so it needs no quoting.
    ...(t.live.kind !== "marker" ? { live: `cast line deploy await-live $deploy${t.workflow ? ` --workflow ${t.workflow}` : ""}${t.deadline ? ` --queue ${Math.ceil(t.deadline / 60_000)}m` : ""}` } : {}),
    // A rollback puts an earlier version back: the steps a release waits on and follows with do not apply to it.
    ...(action !== "rollback" ? Object.fromEntries((["ci", "gate", "rollout", "finish"] as const).flatMap((k) => (t[k] ? [[k, t[k]]] : []))) : {}),
  };
}

/**
 * The step commands for a deploy: a target's when codecast asked for a deploy of one (the deploy names an action),
 * else the line profile's [line.deploy]. The checkout's files are the authority for every command.
 */
export async function deployProfileFor(d: { target: string; action?: string | null; sha?: string | null }, root: string): Promise<{ profile: Partial<LineDeployProfile> | null; root: string; why?: string }> {
  if (d.action) {
    // A checkout whose HEAD does not hold the deploy's commit on the default branch sends what that commit declares
    // (deployAtCommit.ts). A deploy that names no commit yet sends origin's head, which its first step fixes as its sha:
    // read that, fetched, as the steps will.
    const sha = d.sha ?? originHead(root).sha;
    const behind = sha && (await behindCommit(root, sha)) === "behind" ? sha : null;
    const t = (behind ? (await commitTargets(root, behind)).targets : await checkoutTargets(root)).find((x) => x.name === d.target);
    if (!t) return { profile: null, root, why: `No target ${d.target} in ${behind ? `${behind.slice(0, 7)}'s` : "this checkout's"} .codecast/deploy.toml` };
    return { profile: targetDeployProfile(t, d.action as "deploy" | "redeploy" | "rollback"), root };
  }
  const { profile, root: profileRoot } = await loadLineDeployProfile(root);
  return { profile: profile.deploy ?? null, root: profileRoot ?? root, ...(profile.deploy?.command ? {} : { why: "No [line.deploy] command in this checkout's .codecast/line.toml" }) };
}

/**
 * How long the live step waits for a deploy to be recorded live: from the step's start, or, for a deploy that names a
 * GitHub run, from that run's end (awaitLive). The Live station's timeout caps the whole wait.
 */
export const LIVE_WAIT_MS = 30 * 60_000;

/**
 * The longest the live step waits for a GitHub runner to take the deploy's run, and its limit when the target sets no
 * `deadline`: under the Live station's four hours, whose timeout would end the wait with no reason.
 */
export const LIVE_QUEUE_MAX_MS = 210 * 60_000;

/** A GitHub Actions run as the live step reads it: where it stands, how it ended, the workflow file it ran, its attempt. */
export type ActionsRunState = { status: string; conclusion: string | null; path: string; attempt?: number };
type RunRef = { repo: string; id: string };

function ghJson(path: string, jq: string): any {
  const r = ghCli(["api", path, "--jq", jq]);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

/** The run's state from GitHub's API, or null when `gh` cannot read it. */
function ghRunState(run: RunRef): ActionsRunState | null {
  const v = ghJson(`repos/${run.repo}/actions/runs/${run.id}`, "{status, conclusion, path, run_attempt}");
  return v && { status: String(v.status ?? ""), conclusion: v.conclusion ?? null, path: String(v.path ?? ""), attempt: v.run_attempt ?? 1 };
}

/** The jobs of one attempt of the run, as noRunnerTook reads them, or null when `gh` cannot read them. */
function ghRunJobs(run: RunRef, attempt: number): unknown {
  return ghJson(`repos/${run.repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`, "{total_count, jobs: [.jobs[] | {status, conclusion, runner_id, steps}]}");
}

/** A run not yet handed to a runner: GitHub has none free, or another run of its concurrency group is ahead of it. */
const RUN_QUEUED = new Set(["queued", "requested", "pending"]);
/** How many times a failed run's jobs are asked for: GitHub can end the run before it ends its jobs. */
const JOBS_TRIES = 3;

/**
 * The live step of a target codecast reads from elsewhere: wait for the deploy to be recorded live (or failed), for
 * LIVE_WAIT_MS. A deploy that names a GitHub Actions run (its send printed one, or it is the target's `workflow`, DP11)
 * goes live only once that run built and published it, and a run can outlast that wait: dp-5577's was still in its eval
 * gate when Live gave up, dp-8070's was still queued for a Mac. So while the run is going Live waits on, and
 * LIVE_WAIT_MS counts from its end; a run that ends any way but success fails Live at once. A run no runner took tried
 * nothing, and exits LIVE_NO_RUNNER: one GitHub ended for want of a runner, or one still queued after `queueMs`. A run
 * it cannot read, or one of another workflow than the target names, leaves the wait as it was.
 */
export async function awaitLive(opts: {
  deploy: string;
  read: DeployRead;
  /** The target's deploy workflow (`deploy.yml`), when it names one: only a run of it is followed. */
  workflow?: string;
  /** How long the run may wait for a runner (the target's `deadline`), at most LIVE_QUEUE_MAX_MS. */
  queueMs?: number;
  /** The run's state on GitHub (ghRunState); null when it cannot be read. */
  runState?: (run: RunRef) => Promise<ActionsRunState | null> | ActionsRunState | null;
  /** The jobs of the run's attempt (ghRunJobs); null when they cannot be read. */
  runJobs?: (run: RunRef, attempt: number) => unknown;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  waitMs?: number;
  log?: (l: string) => void;
}): Promise<number> {
  const log = opts.log ?? ((l) => console.log(l));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? LIVE_WAIT_MS;
  const queueMs = Math.min(opts.queueMs ?? LIVE_QUEUE_MAX_MS, LIVE_QUEUE_MAX_MS);
  let until = now() + waitMs;
  let ranUntil: number | null = null;
  let ranOf = "";
  let queuedAt: number | null = null;
  // A runner took one of its jobs, so a later job that queues is not a run that never got one.
  let taken = false;
  let jobsAsked = 0;
  let said = "";
  const say = (l: string) => { if (l !== said) { log(l); said = l; } };
  for (;;) {
    const d = await opts.read(opts.deploy);
    if (d?.status === "live") { log(`${opts.deploy} is live${d.sha ? ` at ${String(d.sha).slice(0, 10)}` : ""}${d.version ? ` (${d.version})` : ""}`); return 0; }
    // A newer deploy that went live carries this one's commit: what this one would have shipped is live.
    if (d?.status === "cancelled" && d.superseded_by) { log(`${opts.deploy} is carried by ${d.superseded_by}, which went live`); return 0; }
    if (d?.status === "failed" || d?.status === "cancelled") {
      log(`${opts.deploy} ${d.status}${d.note ? `: ${d.note}` : ""}`);
      return d.no_runner ? LIVE_NO_RUNNER : 1;
    }
    const run = actionsRunOf(d?.url);
    const state = run ? await (opts.runState ?? ghRunState)(run) : null;
    const file = state?.path.split("/").pop();
    if (run && state && (!opts.workflow || file === opts.workflow)) {
      const words = `${file} run ${run.id}`;
      const jobs = () => (opts.runJobs ?? ghRunJobs)(run, state.attempt ?? 1);
      if (state.status !== "completed") {
        until = now() + waitMs;
        ranUntil = until;
        ranOf = file!;
        if (!taken && RUN_QUEUED.has(state.status)) {
          queuedAt ??= now();
          say(`Waiting for a GitHub runner for ${words}`);
          if (now() - queuedAt >= queueMs) {
            const took = runnerTookAny(await jobs());
            if (took === false) {
              log(`${words} never got a GitHub runner in ${Math.round(queueMs / 60_000)} minutes, so nothing was tried: ${d.url}`);
              return LIVE_NO_RUNNER;
            }
            taken = took === true;
          }
        } else {
          if (state.status === "in_progress") {
            if (queuedAt !== null && !taken) say(`A GitHub runner took ${words}`);
            taken = true;
          }
          queuedAt = null;
          say(`${words} is ${state.status.replace(/_/g, " ")}: Live waits until it ends`);
        }
      } else if (state.conclusion !== "success") {
        const unrun = state.conclusion === "failure" ? noRunnerTook(await jobs()) : false;
        if (unrun === null && ++jobsAsked < JOBS_TRIES) { await sleep(opts.pollMs ?? 20_000); continue; }
        if (unrun) { log(noRunnerNote(file!)); return LIVE_NO_RUNNER; }
        log(`${opts.deploy}: its ${file} run ended ${state.conclusion ?? "with no conclusion"}: ${d.url}`);
        return 1;
      } else say(`${words} succeeded; waiting for ${opts.deploy} to be recorded live`);
    } else if (run) {
      const why = state ? `Run ${run.id} is ${state.path}, not ${opts.workflow}` : `Could not read run ${run.id} on GitHub`;
      say(`${why}; Live waits ${Math.round(waitMs / 60_000)} minutes`);
    }
    if (now() >= until) break;
    await sleep(opts.pollMs ?? 20_000);
  }
  log(`${opts.deploy} was not recorded live within ${Math.round(waitMs / 60_000)} minutes${ranUntil === until ? ` of its ${ranOf} run ending` : ""}`);
  return 1;
}

/** The targets view in words, for `cast line deploy targets`. */
/** "just now", "3m ago", "5h ago", "2d ago". */
function agoWords(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

/** A target's dev push (a dev watcher's push of a working tree after the live deploy) in one line, as the Deploys
 *  page says it: `uncommitted push · ana-mac · Ana · 3m ago · 2 files`. */
export function devPushLine(p: TargetDevPush, now: number = Date.now()): string {
  return [
    p.dirty > 0 ? "uncommitted push" : `dev push of ${p.sha.slice(0, 7)}`,
    p.machine,
    p.by,
    agoWords(now - p.at),
    p.dirty > 0 ? `${p.dirty} ${p.dirty === 1 ? "file" : "files"}` : null,
    p.adds_count ? `added ${p.adds_count}` : null,
    p.drops_count ? `dropped ${p.drops_count}` : null,
  ].filter(Boolean).join(" · ");
}

export function formatTargets(view: { targets: any[] }, now: number = Date.now()): string {
  if (!view.targets.length) return "No deploy targets published. Declare one as a [[target]] in .codecast/deploy.toml, then: cast line deploy targets --publish";
  const out: string[] = [];
  const short = (s: string | null | undefined) => (s ? s.slice(0, 9) : "-");
  for (const t of view.targets) {
    const live = t.live ? `${t.live.short_id} ${short(t.live.sha)}${t.live.version ? ` ${t.live.version}` : ""}, ${new Date(t.live.live_at ?? t.live.created_at).toLocaleString()}` : "nothing recorded live";
    out.push(`${t.name}  live: ${live}${t.open ? `  · ${t.open.short_id} ${t.open.status}` : ""}`);
    // Prod runs someone's uncommitted work on top of the live deploy.
    if (t.dev_push) out.push(`  ${devPushLine(t.dev_push, now)}`);
    const q = t.queue;
    // What an open deploy is sending is not waiting: split as the Deploys page splits it (splitQueue). The older
    // commits the queue counted but did not list go with it when it sends any.
    const listed: QueueCommit[] = q.groups.flatMap((g: any) => g.commits).sort((a: QueueCommit, b: QueueCommit) => (b.main_at ?? b.at) - (a.main_at ?? a.at));
    // The open row first: it alone carries its commits' shas (commit_rows), which history's copy of it lacks.
    const deploys = [t.open, t.live, ...(t.history ?? [])].filter((d, i, all) => d && all.findIndex((x) => x?.short_id === d.short_id) === i);
    const { going, sending, next } = splitQueue(listed, deploys, q.head_sha);
    const older = Math.max(0, q.commits - q.shown);
    const sent = sending.length ? sending.length + older : 0;
    const waiting = q.commits - sent;
    if (!q.known) out.push(`  waiting: unknown (the live sha is not on main as codecast knows it)`);
    else if (!q.commits) out.push(`  nothing waiting${q.untouched ? ` (${q.untouched} commit${q.untouched === 1 ? " on main touches" : "s on main touch"} none of its paths)` : ""}`);
    else {
      if (going && sent) out.push(`  ${sent} commit${sent === 1 ? "" : "s"} going out in ${going.short_id}`);
      if (!waiting) out.push(`  nothing else waiting`);
      else {
        out.push(`  ${waiting} commit${waiting === 1 ? "" : "s"} waiting, CI on main's head ${q.head_ci}`);
        for (const g of groupQueueBySession(next)) {
          out.push(`    ${g.session ? `${g.session.short_id} ${g.session.title ?? ""}` : "(no session)"}  CI ${g.ci}`);
          for (const c of g.commits.slice(0, 5)) out.push(`      ${short(c.sha)} ${c.ci.padEnd(7)} ${c.subject}${c.tasks.length ? `  ${c.tasks.map((x: any) => x.short_id).filter(Boolean).join(" ")}` : ""}`);
          if (g.commits.length > 5) out.push(`      +${g.commits.length - 5} more`);
        }
        if (!sent && older) out.push(`    +${older} older`);
      }
    }
  }
  return out.join("\n");
}
