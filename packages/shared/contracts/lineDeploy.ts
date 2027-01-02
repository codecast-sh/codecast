/** Triggers accepted by new profiles; schedule and count remain reserved. */
export const LINE_DEPLOY_TRIGGERS = ["person", "schedule", "count"] as const;
/** Stored profiles may still contain the retired trigger; it no longer starts work. */
export type LineDeployTrigger = (typeof LINE_DEPLOY_TRIGGERS)[number] | "role";

/**
 * A deploy's steps, in order (deploys.md DP8): each a station of the shipped
 * `line-deploy` graph and a command of `[line.deploy]`. `send` is the team's
 * deploy path (`command`); a step whose command is left out passes with a
 * note. `finish` runs once the deploy is live (a target's `finish`, deploys.md
 * DP15). `watch` is codecast's own: the deploy goes live and its fixes are
 * watched from then.
 */
export const LINE_DEPLOY_STEPS = ["ci", "send", "gate", "rollout", "live", "finish"] as const;
export type LineDeployStep = (typeof LINE_DEPLOY_STEPS)[number];
export const LINE_DEPLOY_STEP_LABELS: Record<LineDeployStep | "watch", string> = {
  ci: "CI",
  send: "Send",
  gate: "Gate",
  rollout: "Roll out",
  live: "Live",
  finish: "Finish",
  watch: "Watch",
};

/** The shipped graph a deploy runs on (cli workflow/templates/line-deploy.cast). */
export const LINE_DEPLOY_GRAPH = "line-deploy";

/** The `[line.deploy]` section of a line profile (line-profile.md LP2). */
export type LineDeployProfile = {
  /** The team's deploy path (the send step), run from the checkout's root, or from a clean worktree at the deploy's
   *  commit when the checkout's HEAD does not hold it on the default branch (deployAtCommit.ts). $sha, $deploy and
   *  $actor expand. */
  command: string | null;
  /** The surface or environment its markers report ("backend", "production"): how the marker finds the deploy it finishes. */
  target: string | null;
  trigger: LineDeployTrigger;
  /** Legacy stored profile field; grants no deploy authority. */
  role?: string | null;
  /** Before the send: the deploy sha's CI verdict. */
  ci?: string | null;
  /** After the send: the eval gate's verdict on what went out. */
  gate?: string | null;
  /** After the gate: the rollout finishing. */
  rollout?: string | null;
  /** After the rollout: production answering with the deploy sha. */
  live?: string | null;
  /** Once live: what follows the deploy. A deploy target's `finish`; a line profile names none. */
  finish?: string | null;
};

export const LINE_DEPLOY_KEYS = ["command", "target", "trigger", "role", "ci", "gate", "rollout", "live"] as const;
export const LINE_DEPLOY_DEFAULTS: LineDeployProfile = { command: null, target: null, trigger: "person" };

/** The profile command each step runs. */
export const deployStepCommand = (d: Partial<LineDeployProfile> | null | undefined, step: LineDeployStep): string | null =>
  (step === "send" ? d?.command : d?.[step]) ?? null;

/** A target's name as a marker writes it: the surface or the environment, lowercased. */
export const normalizeDeployTarget = (s: string | null | undefined): string | null => {
  const t = (s ?? "").trim().toLowerCase();
  return t || null;
};

/** A role handle as a profile may write it (`release`, `@release`). */
export const normalizeRoleHandle = (s: string | null | undefined): string | null => {
  const t = (s ?? "").trim().replace(/^@/, "").toLowerCase();
  return t || null;
};

// A line that says nothing of why a step failed: a warning, a stack frame, a caret under a quoted line, a runtime's
// version banner, a cut marker, a frame's tail a cut left, the bare exit code, a runner's line that only repeats the last line as
// it exited ("exited 1: ...") or only says the run failed ("==> run dp-N: failed"), and a wrapper's line that only says what it ran failed (npm's
// lifecycle and boilerplate lines, bun's and yarn's "exited with code", make's "Error 1").
const NOISE = /^(?:(?:npm )?warn\b|warning\b|==> run \S+: failed$|exited \d+: |at\s|\^+$|node\.js v\d|.*characters cut …$|exited \d+$|npm (?:err!?|error) |error:? (?:script|command) ["'`]?\S+["'`]? (?:exited|failed)\b|error command failed\b|elifecycle\b|make(?:\[\d+\])?: \*\*\*|command failed with exit code\b|<anonymous|\S+:\d+$|\S*:\d+:\d+\)$|.*\([^()\s]+:\d+:\d+\)$|[-=_*#.\s]+$)/i;
const CAUSE = /\b(?:required|not found|denied|missing|unauthori[sz]ed|forbidden|permission|no such|not set|expired|already in flight|still waiting|error|failed|fatal|cannot|could not|refused)\b/i;
const CAUSE_MAX = 240;

/** Forward only the machine's own diagnosis from a private CI log: no disk or
 * memory, or a git store that could not complete a fetch (dp-11434, which lost a
 * CLI release). Another machine has its own. Exit 137 is a possible OOM kill. It
 * cannot tell us who sent SIGKILL. */
export function sendResourceFailure(output: string, code?: number): string | null {
  if (/\bENOSPC\b|no space left on device/i.test(output)) return "ENOSPC: no space left on device";
  if (/JavaScript heap out of memory/i.test(output)) return "JavaScript heap out of memory";
  if (/did not send all necessary objects/i.test(output)) return "git fetch: did not send all necessary objects";
  if (code === 137 || /^exited 137(?:$|: )|##\[error\]Process completed with exit code 137\.|SIGKILL \(exit 137\)/m.test(output)) return "SIGKILL (exit 137)";
  return null;
}

/**
 * The one line of a failed step's output that says why (deploys.md DP9): the last line that names what it needed or an
 * error, nearest the end where the failure is, else the last line that is no warning or stack frame; never the
 * warnings and frames a tool prints around it, nor a wrapper's line that only says the command it ran failed. Cut to
 * one line. Null for output with nothing to say.
 */
export function deployCauseLine(output: string | null | undefined): string | null {
  // eslint-disable-next-line no-control-regex
  const lines = (output ?? "").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !NOISE.test(l));
  const line = lines.filter((l) => CAUSE.test(l)).pop() ?? lines[lines.length - 1];
  if (!line) return null;
  return line.length > CAUSE_MAX ? `${line.slice(0, CAUSE_MAX - 1)}…` : line;
}

/**
 * A deploy note's headline: its first line when that already names the cause ("Stopped at Send: <cause>"), else
 * "Stopped at <step>: <cause>" from the log under it, for a note written before the stop named its cause.
 */
export function deployNoteHeadline(note: string | null | undefined): string | null {
  const text = (note ?? "").trim();
  if (!text) return null;
  const [first, ...rest] = text.split("\n");
  // A stop whose named cause says nothing (a note written while a runner's "==> run dp-N: failed" read as the cause)
  // reads its cause from the log under it again.
  const stop = first.match(/^(Stopped at [^.:]+)(?:\.|: (.*))?$/);
  if (!stop) return deployCauseLine(first) ?? first.trim();
  if (stop[2] && deployCauseLine(stop[2])) return first.trim();
  const cause = deployCauseLine(rest.join("\n"));
  return cause ? `${stop[1]}: ${cause}` : `${stop[1]}.`;
}

/**
 * How far a line's deploy target is behind main (ct-114502): the sha production runs, as its live reader (a health or
 * version endpoint) last read it or else its last live deploy, the commits on main after it that touch the target,
 * and the deploys that failed since it went live, the newest first with the line that says why.
 */
export type DeployTargetBehind = {
  target: string;
  repository: string;
  live_sha: string | null;
  /** When the live reader read live_sha; null when it came from the last live deploy. */
  read_at: number | null;
  /** Commits on main after live_sha that touch the target; null when live_sha is not a commit codecast has read on main. */
  behind: number | null;
  head_sha: string | null;
  failed: number;
  failures: Array<{ short_id: string; sha: string | null; at: number; reason: string | null }>;
};

/** The steps of a deploy that push a commit out. Gate reads a verdict and Live a health check; neither pushes. */
export const PUSHING_STEPS: ReadonlySet<string> = new Set(["send", "rollout"]);

/**
 * Whether a deploy can no longer push a commit, so a rollback queued behind it (waits_for) may run: none of its
 * pushing steps is running, and it is closed (live, failed, cancelled, or gone) or its Roll out has finished. A step
 * the runner has not started stays pending, and a cancelled run starts none, so a deploy cancelled before its Send
 * began, or between its Send and its Roll out, reads as done at once. Shared by the CLI's wait and the server's check.
 */
export function deployCannotPush(d: { status?: string | null; steps?: ReadonlyArray<{ id: string; status: string }> | null } | null | undefined): boolean {
  if (!d) return true;
  const steps = d.steps ?? [];
  if (steps.some((s) => PUSHING_STEPS.has(s.id) && s.status === "running")) return false;
  if (d.status !== "requested" && d.status !== "running") return true;
  return steps.some((s) => s.id === "rollout" && (s.status === "completed" || s.status === "failed"));
}

/**
 * Whether a pause may cancel a deploy a machine runs: one still requested, or running with no pushing step running
 * or entered (its CLI said it was about to run that step's command before the runner marked the step running), and
 * its Roll out not begun. Cancelling closes the row and stops its run, so nothing it has not pushed goes out. A deploy
 * that is past this point when the pause lands is cancelled as it enters its next step (deploys.report `entering`).
 */
export function pauseMayCancel(d: { status?: string | null; entered?: string | null; steps?: ReadonlyArray<{ id: string; status: string }> | null }): boolean {
  if (d.status === "requested") return true;
  if (d.status !== "running") return false;
  const steps = d.steps ?? [];
  if (steps.some((s) => PUSHING_STEPS.has(s.id) && s.status === "running")) return false;
  if (d.entered && PUSHING_STEPS.has(d.entered) && !steps.some((s) => s.id === d.entered && (s.status === "completed" || s.status === "failed"))) return false;
  return !steps.some((s) => s.id === "rollout" && s.status !== "pending");
}

/**
 * The exit a deploy's send command uses for "gave up before sending anything; try this commit again" (EX_TEMPFAIL):
 * the CLI release's CI verdict never came (infra, or its wait ran out), and a rerun of that CI may still pass the
 * commit. Such a failure is not a tried commit, so the automatic deploys do not hold it back (convex deploySendHold.ts
 * deployRan): the runner reports no `sent` for it.
 */
export const SEND_NOTHING_SENT = 75;

/**
 * The exit a deploy's send command uses for "its commit's CI ended red, so nothing was released": the CLI release cut
 * the commit while CI ran (start = "merge") and CI then failed it. The deploy fails and holds that commit like any
 * tried send, but CI's red is its own report, so the Returned station files no deploy regression for it.
 */
export const SEND_CI_RED = 78;

/** Linux won the claim before the cutoff. The CLI deploy's Live station takes over the wait. */
export const FINALIZE_PUBLISHING = 77;
export const CLI_SEND_MS = 90 * 60_000;

/**
 * The exit a deploy's live step uses for "no GitHub runner ever took its run, so nothing was tried": the Returned station
 * then reports the deploy as one that sent nothing (`no_runner`), so its commit is sent again, and files no regression.
 */
export const LIVE_NO_RUNNER = 76;

/**
 * The exit a deploy's step uses for "this deploy was cancelled before anything rolled out": stopped by hand, or replaced
 * by a newer one while it waited. The Returned station then reports it cancelled and files no regression. Its commit
 * stays held like a failed one's, so the automatic deploys do not at once send again what somebody stopped.
 */
export const DEPLOY_CANCELLED = 79;

/** The finding a failed step files (DP9): one problem per project, target and step, whatever the deploy. */
export function deployFailureSignal(d: any, step: LineDeployStep | null, note: string | null) {
  const label = step ? LINE_DEPLOY_STEP_LABELS[step] : "a step";
  const project = d.project_id ?? "workspace";
  const carried = (d.carries ?? []).map((c: any) => `- ${c.task_short_id ?? c.change_short_id ?? c.task_id ?? c.change_id} ${c.task_title ?? c.change_title ?? ""}`.trimEnd());
  return {
    source: "deploy",
    kind: "regression" as const,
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
