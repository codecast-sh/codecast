// The daemon's run of a deploy it claimed (its line_deploy command), and the exit report that follows it (ct-112105).
// dp-5862 (Dec 15) was claimed by a daemon whose `cast line deploy run` exited 1 while the backend shed load: the exit
// reached only the daemon log, so the deploy sat at requested for two hours, its output kept nowhere. Now the exit goes
// to the deploy too, with the redacted tail of what the run printed, until the server takes it.

import * as fs from "node:fs";
import { cliFetch } from "./cliHttp.js";
import { redactSecrets } from "./redact.js";
import { SECRET_PAYLOAD_MAX } from "@codecast/shared/contracts/secrets";
import { DEPLOY_OUTPUT_TAIL_MAX } from "@codecast/shared/contracts/deploys";
import { deployCauseLine } from "@codecast/shared/contracts/lineDeploy";

/** One try at the exit report: taken, or refused with whether trying again can help. */
export type ExitReportAnswer = { ok: true } | { ok: false; retry: boolean; why: string };
export type ExitReport = { deploy: string; exited: number; output: string; note?: string };

/**
 * How long the runner keeps offering an exit report, and the waits between tries: 2 s doubling to a minute, for half an
 * hour. Convex sheds load for seconds to minutes at a time (dp-5862's report was lost inside one such spell), and a
 * deploy left at requested blocks every later auto-deploy, so the report outlasts a long spell rather than giving up
 * inside it.
 */
export const EXIT_REPORT_DEADLINE_MS = 30 * 60 * 1000;
export const exitReportBackoffMs = (attempt: number) => Math.min(60_000, 2_000 * 2 ** attempt);

/**
 * Keeps the last `max` characters of a stream fed in pieces, redacted. The tail goes to a team-visible deploy and the
 * daemon log, and a deploy script can echo a token or dump its environment. So it goes through `redact` (the daemon's
 * redactSecrets, Vault values included) before anyone reads it. The raw text kept runs a secret's maximum size past the
 * cut, and the cut comes after redaction, so a value straddling the cut is still replaced whole.
 */
export function tailKeeper(max: number = DEPLOY_OUTPUT_TAIL_MAX, redact: (text: string) => string = redactSecrets): { feed: (chunk: string) => void; text: () => string } {
  let raw = "";
  return {
    feed: (chunk) => { raw = (raw + chunk).slice(-(max + SECRET_PAYLOAD_MAX)); },
    text: () => redact(raw).slice(-max),
  };
}

/** Send `report` until the server takes it, a refusal says trying again cannot help, or the deadline passes. */
export async function reportUntilTaken(
  send: () => Promise<ExitReportAnswer>,
  opts: { log: (line: string) => void; what: string; sleep?: (ms: number) => Promise<void>; now?: () => number; deadlineMs?: number },
): Promise<{ taken: boolean; attempts: number }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const until = now() + (opts.deadlineMs ?? EXIT_REPORT_DEADLINE_MS);
  for (let attempt = 0; ; attempt++) {
    let answer: ExitReportAnswer;
    try {
      answer = await send();
    } catch (err) {
      answer = { ok: false, retry: true, why: err instanceof Error ? err.message : String(err) };
    }
    if (answer.ok) {
      if (attempt > 0) opts.log(`${opts.what}: taken on try ${attempt + 1}`);
      return { taken: true, attempts: attempt + 1 };
    }
    const wait = exitReportBackoffMs(attempt);
    if (!answer.retry || now() + wait > until) {
      opts.log(`${opts.what}: not taken after ${attempt + 1} tr${attempt ? "ies" : "y"}, giving up (${answer.why.slice(0, 300)})`);
      return { taken: false, attempts: attempt + 1 };
    }
    opts.log(`${opts.what}: not taken (${answer.why.slice(0, 200)}); trying again in ${Math.round(wait / 1000)}s`);
    await sleep(wait);
  }
}

/** One try at posting an exit report to the server: a 5xx, a 429 or no answer can pass; any other refusal will not. */
export function postExitReport(siteUrl: string, apiToken: string): (body: ExitReport) => Promise<ExitReportAnswer> {
  return async (body) => {
    const res = await cliFetch(`${siteUrl}/cli/line/deploy/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: apiToken, ...body }),
    }, { timeoutMs: 30_000 });
    if (res.ok) return { ok: true };
    const text = await res.text().catch(() => "");
    return { ok: false, retry: res.status >= 500 || res.status === 429, why: `HTTP ${res.status}${text ? ` ${text.replace(/\s+/g, " ").slice(0, 200)}` : ""}` };
  };
}

/**
 * The daemon's run of a deploy it claimed (its line_deploy command): `run` is `cast line deploy run dp-N`, fed each
 * piece of its stdout and stderr in the order they came. The daemon log gets the exit and, when it is not 0, the tail of
 * the output; the deploy gets the same exit report, sent until the server takes it. A run that exits 0 went live or
 * found nothing to do, and its steps said so already.
 */
export async function runClaimedDeploy(opts: {
  deploy: string;
  run: (onOutput: (chunk: string) => void) => Promise<number | null>;
  report: (body: ExitReport) => Promise<ExitReportAnswer>;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  /** Masks secrets in the tail before it is logged or reported (default: redactSecrets). */
  redact?: (text: string) => string;
}): Promise<{ code: number; tail: string; reported: boolean | null }> {
  const tail = tailKeeper(DEPLOY_OUTPUT_TAIL_MAX, opts.redact);
  const code = (await opts.run(tail.feed)) ?? 1;
  opts.log(`[LINE] Deploy ${opts.deploy}: exit ${code}`);
  if (code === 0) return { code, tail: tail.text(), reported: null };
  const output = tail.text();
  if (output.trim()) opts.log(`[LINE] Deploy ${opts.deploy} output, last ${output.length} characters:\n${output.replace(/\n$/, "").split("\n").map((l) => `  | ${l}`).join("\n")}`);
  const lastLine = output.trim().split("\n").pop()?.trim() ?? "";
  const cause = deployCauseLine(output) ?? (lastLine || null);
  const { taken } = await reportUntilTaken(
    () => opts.report({ deploy: opts.deploy, exited: code, output, ...(cause ? { note: cause.slice(0, 400) } : {}) }),
    { log: opts.log, what: `[LINE] Deploy ${opts.deploy} exit report`, sleep: opts.sleep, deadlineMs: opts.deadlineMs },
  );
  return { code, tail: output, reported: taken };
}

/** How the daemon runs a cast command (its runCastCommand): with the agent PATH, each piece of output handed over. */
export type RunCast = (argv: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number; onOutput: (chunk: string) => void }) => Promise<{ code: number | null; stderr: string }>;

/**
 * The daemon's line_deploy command (deploys.md DP2): the Line page or the line's role asked for dp-N, and `cast line
 * deploy run` in the checkout that publishes the line runs its steps as the line-deploy graph (DP8). CI and an eval gate
 * take hours, so this answers at once and the run goes on behind it. A refusal before the run (no checkout here) is
 * reported to the deploy the same way as a failed run, or the deploy would wait at requested. args: { deploy, root }.
 */
export function startLineDeploy(commandArgs: string | undefined, o: { siteUrl: string; token: string; log: (line: string) => void; runCast: RunCast }): { accepted: string } {
  const args = (() => { try { return commandArgs ? JSON.parse(commandArgs) : {}; } catch { return {}; } })();
  if (typeof args.deploy !== "string" || !/^dp-\d+$/.test(args.deploy)) throw new Error("line_deploy needs the deploy's ref (dp-N)");
  const deploy: string = args.deploy;
  const report = postExitReport(o.siteUrl, o.token);
  const settle = (p: Promise<unknown>) => void p.catch((err) => o.log(`[LINE] Deploy ${deploy}: ${err instanceof Error ? err.message : String(err)}`));
  if (typeof args.root !== "string" || !fs.existsSync(args.root)) {
    const refusal = `No checkout at ${args.root} on this machine`;
    settle(runClaimedDeploy({ deploy, run: async (onOutput) => { onOutput(`${refusal}\n`); return 1; }, report, log: o.log }));
    throw new Error(refusal);
  }
  const root: string = args.root;
  settle(runClaimedDeploy({
    deploy,
    run: async (onOutput) => {
      const r = await o.runCast(["line", "deploy", "run", deploy], { cwd: root, env: { CODECAST_CWD: root }, timeoutMs: 10 * 60 * 60 * 1000, onOutput });
      // A child that never started printed nothing; its spawn error is the output.
      if (r.code === -1 && r.stderr) onOutput(r.stderr);
      return r.code;
    },
    report,
    log: o.log,
  }));
  return { accepted: deploy };
}
