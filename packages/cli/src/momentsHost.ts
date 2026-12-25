// The host half of bringing moments (docs/architecture/learning-loop.md LL7).
// A product's extractor is code in its repo, .codecast/moments/<kind>.ts,
// that reads the product's own read-only data and prints one moment as JSON.
// The machine that published it runs it: the daemon claims due moments, runs
// each extractor in the checkout the way a line station runs a script (its
// own process, the checkout as cwd, a timeout), and hands the output back.
//
// A source keeps moment bodies on this host unless a person chose codecast
// storage. Here they are written under ~/.local/share/codecast/moments-shadow
// and dropped after 30 days; the server reads them only in hand, to judge.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, findOnPath, TOOL_PATH, execFileAsync } from "./proc.js";
import { codecastPath } from "./codecastDir.js";
import { MOMENT_LIMITS, type ExtractorInput } from "@codecast/shared/contracts/moments";
import type { JudgeHandoff } from "@codecast/shared/contracts/judges";
import type { ModelCallResult, ModelCallSpec } from "@codecast/shared/contracts/modelCall";
import { subscriptionModelCall } from "./subscriptionCall.js";

export const MOMENTS_DIR = ".codecast/moments";
export const JUDGES_DIR = ".codecast/judges";

/** Where this machine notes the checkouts it published extractors from; the daemon claims only when it holds one. */
export function hostFile(): string {
  return codecastPath("moments-host.json");
}

/** Where host-kept moment bodies live. */
export function shadowDir(): string {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "codecast", "moments-shadow");
}

export function readHostRoots(): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(hostFile(), "utf8"));
    return Array.isArray(parsed?.roots) ? parsed.roots.filter((r: unknown) => typeof r === "string") : [];
  } catch {
    return [];
  }
}

/** Whether `root` is a linked git worktree. One is removed once its work lands, and extractors published from it fail from then on. */
export async function isLinkedWorktree(root: string): Promise<boolean> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd: root, encoding: "utf8" } as any);
  const [dir, common] = String(stdout).trim().split("\n");
  return dir !== common;
}

/** Notes (or forgets, with no extractors) a checkout this machine extracts for. */
export function noteHostRoot(root: string, extracts: boolean): void {
  const roots = new Set(readHostRoots());
  if (extracts) roots.add(root);
  else roots.delete(root);
  fs.mkdirSync(path.dirname(hostFile()), { recursive: true });
  fs.writeFileSync(hostFile(), JSON.stringify({ roots: [...roots] }, null, 2) + "\n");
}

/** The file's git blob sha: the extractor's or judge's version, the same before and after a commit. */
export async function fileVersion(file: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["hash-object", file], { cwd: path.dirname(file), encoding: "utf8" } as any);
  return String(stdout).trim();
}

export type MomentClaim = {
  moment: string;
  source: string;
  input: ExtractorInput;
  extractor: { path: string; root: string; version: string; timeout_ms: number };
  storage: "host" | "codecast";
};

export type ExtractResult = { output?: string; error?: string; version: string };

/** The bun that runs a product's scripts (an extractor, a judge's gateway, the dry-run harness). */
export function bunPath(): string {
  return findOnPath("bun", [TOOL_PATH, path.join(os.homedir(), ".bun", "bin")].join(path.delimiter)) ?? "bun";
}

/**
 * What a failed extractor said, in its own words. An uncaught throw in bun
 * prints the source line and a caret, `error: <message>`, the error's fields,
 * its frames, blank lines and a `Bun vX (os)` footer, and under GitHub Actions a
 * `::error file=…` workflow annotation; only the message and its fields say
 * what went wrong, so the rest goes. Other stderr keeps its last lines.
 */
export function extractorLastWords(stderr: string): string {
  const lines = stderr.split("\n").filter((l) =>
    l.trim() !== "" && !/^\s+at /.test(l) && !/^Bun v\d/.test(l) && !/^\s*\d+ \| /.test(l) && !/^\s*\^\s*$/.test(l) && !/^::[a-z-]+( |::)/.test(l));
  let thrown = -1;
  lines.forEach((l, i) => { if (/^(error|[A-Za-z]*Error)(: |$)/.test(l)) thrown = i; });
  const words = thrown >= 0 ? lines.slice(thrown) : lines.slice(-3);
  return words.map((l) => l.trim()).join(" ").slice(0, 400);
}

/**
 * Runs one extractor on one claim: `bun <file>` in the checkout with the
 * event on stdin. Its stdout is the moment; a non-zero exit, a timeout or
 * output past the moment's size cap is a failure with the reason in words.
 */
export async function runExtractor(claim: MomentClaim, opts: { bun?: string } = {}): Promise<ExtractResult> {
  const file = path.join(claim.extractor.root, claim.extractor.path);
  if (!fs.existsSync(file)) return { error: `${claim.extractor.path} is not in ${claim.extractor.root}`, version: claim.extractor.version };
  const version = await fileVersion(file).catch(() => claim.extractor.version);
  return await new Promise<ExtractResult>((resolve) => {
    const child = spawn(opts.bun ?? bunPath(), [file], { cwd: claim.extractor.root, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CODECAST_MOMENT: claim.moment } });
    let out = "";
    let err = "";
    let over = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ error: `the extractor ran past ${Math.round(claim.extractor.timeout_ms / 1000)}s`, version });
    }, claim.extractor.timeout_ms);
    child.stdout!.on("data", (d: Buffer) => {
      out += d.toString("utf8");
      if (out.length > MOMENT_LIMITS.json_bytes && !over) {
        over = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr!.on("data", (d: Buffer) => { err = (err + d.toString("utf8")).slice(-4000); });
    child.on("error", (e: Error) => { clearTimeout(timer); resolve({ error: e.message, version }); });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      if (over) return resolve({ error: `the moment is over ${MOMENT_LIMITS.json_bytes} bytes`, version });
      if (code !== 0) return resolve({ error: `the extractor exited ${code}: ${extractorLastWords(err)}`, version });
      resolve({ output: out, version });
    });
    child.stdin!.end(JSON.stringify(claim.input));
  });
}

/** A host-kept body, written where only this machine reads it. */
export function keepOnHost(claim: MomentClaim, output: string, version: string, now: number): string {
  const dir = path.join(shadowDir(), claim.source.replace(/[^A-Za-z0-9_-]/g, "_"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${claim.moment}.json`);
  fs.writeFileSync(file, JSON.stringify({ moment: claim.moment, input: claim.input, extractor: { path: claim.extractor.path, version }, extracted_at: now, output: JSON.parse(output) }, null, 2) + "\n", { mode: 0o600 });
  return file;
}

/**
 * Host-kept bodies past 30 days go, the same retention codecast storage has.
 * Only the `<moment>.json` files keepOnHost writes: anything else under the
 * shadow root was put there by someone else and is not ours to remove.
 */
export function pruneHostMoments(now: number): number {
  let removed = 0;
  const root = shadowDir();
  for (const source of fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []) {
    if (!source.isDirectory()) continue;
    const dir = path.join(root, source.name);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = path.join(dir, entry.name);
      if (now - fs.statSync(file).mtimeMs > MOMENT_LIMITS.retention_ms) {
        fs.rmSync(file, { force: true });
        removed++;
      }
    }
  }
  return removed;
}

/**
 * Judging handed to this machine (a source that judges on subscription): each
 * request run on this machine's Claude Code login, one at a time since the
 * login's window is shared with every other session on it, and the replies
 * handed back to `/cli/moments/judged`, where they are recorded as an API
 * reply is. `scope` is what names the moment's owner there: the daemon's
 * device_id, or a person's workspace scope.
 */
export async function judgeHere(
  handoff: JudgeHandoff,
  post: (route: string, body: Record<string, unknown>) => Promise<any>,
  scope: Record<string, unknown>,
  call: (spec: ModelCallSpec) => Promise<ModelCallResult> = (spec) => subscriptionModelCall(spec),
): Promise<Array<{ judge: string; status: string; findings: number; filed: number; reason?: string; cost_usd: number }>> {
  const results = [];
  for (const { judge, request } of handoff.requests) {
    const r = await call(request);
    results.push({
      judge,
      result: r.ok
        ? { ok: true, text: r.text, input_tokens: r.usage.input_tokens, output_tokens: r.usage.output_tokens, ...(r.stop_reason !== undefined ? { stop_reason: r.stop_reason } : {}) }
        : { ok: false, error: r.error },
    });
  }
  const reply = await post("/cli/moments/judged", { ...scope, moment: handoff.moment, clock: handoff.clock, ...(handoff.lines?.length ? { lines: handoff.lines } : {}), record: JSON.stringify(handoff.record), results });
  return reply?.judged ?? [];
}

export type MomentsTickDeps = {
  post: (route: string, body: Record<string, unknown>) => Promise<any>;
  deviceId: string;
  now?: () => number;
  log?: (line: string) => void;
  run?: (claim: MomentClaim) => Promise<ExtractResult>;
  /** Runs one judge request handed to this machine; the subscription call by default. */
  judgeCall?: (spec: ModelCallSpec) => Promise<ModelCallResult>;
  /** Moments one claim takes (EXTRACT_PARALLEL by default). */
  limit?: number;
};

/** Extractors one pass runs at once, and moments it claims. */
export const EXTRACT_PARALLEL = 4;

/**
 * One pass: claim what is due on this machine, extract each, keep host
 * bodies here, and hand every result back (the server stores and judges).
 * Returns what happened per moment, in claim order.
 */
export async function tickMoments(deps: MomentsTickDeps): Promise<Array<{ moment: string; status: string; error?: string }>> {
  const claims: MomentClaim[] = (await deps.post("/cli/moments/claim", { device_id: deps.deviceId, limit: deps.limit ?? EXTRACT_PARALLEL })) ?? [];
  const out: Array<{ moment: string; status: string; error?: string }> = new Array(claims.length);
  // Extractors run side by side: each mostly waits on the product's database.
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(EXTRACT_PARALLEL, claims.length) }, async () => {
    for (let i = next++; i < claims.length; i = next++) out[i] = await handOne(deps, claims[i]!);
  }));
  return out;
}

let judgingTurn: Promise<unknown> = Promise.resolve();

async function handOne(deps: MomentsTickDeps, claim: MomentClaim): Promise<{ moment: string; status: string; error?: string }> {
  const now = deps.now ?? Date.now;
  const result = await (deps.run ?? runExtractor)(claim);
  if (result.output !== undefined && claim.storage === "host") {
    try {
      keepOnHost(claim, result.output, result.version, now());
    } catch (err) {
      result.error = `could not keep the moment on this machine: ${err instanceof Error ? err.message : String(err)}`;
      delete result.output;
    }
  }
  const reply = await deps.post("/cli/moments/complete", {
    device_id: deps.deviceId,
    moment: claim.moment,
    extractor_version: result.version,
    ...(result.output !== undefined ? { output: result.output } : { error: result.error ?? "the extractor printed nothing" }),
  }).catch((err: unknown) => ({ status: "unreported", error: err instanceof Error ? err.message : String(err) }));
  const outcome = { moment: claim.moment, status: reply?.status ?? "unreported", ...(reply?.error ? { error: reply.error } : {}) };
  deps.log?.(`[MOMENTS] ${claim.moment} ${claim.input.kind}/${claim.input.subject}: ${reply?.status ?? "unreported"}${reply?.error ? ` (${reply.error})` : ""}`);
  if (reply?.judge_here) {
    // Extractions run side by side; subscription judging stays one call at a time on the login (judgeHere).
    const turn = judgingTurn.then(() => judgeHere(reply.judge_here, deps.post, { device_id: deps.deviceId }, deps.judgeCall));
    judgingTurn = turn.catch(() => {});
    const judged = await turn
      .catch((err: unknown) => [{ judge: "*", status: "unreported", findings: 0, filed: 0, reason: err instanceof Error ? err.message : String(err), cost_usd: 0 }]);
    deps.log?.(`[MOMENTS] ${claim.moment} judged on this machine: ${judged.map((j) => `${j.judge} ${j.status}${j.status === "ok" ? ` ${j.findings} found` : j.reason ? ` (${j.reason})` : ""}`).join("; ") || "no judges"}`);
  }
  return outcome;
}

let lastPrune = 0;
let ticking = false;

/**
 * The daemon's pass (daemon.ts): nothing unless this machine published
 * extractors; then prune host bodies once a day and run what is due. One
 * pass at a time, so a slow extractor never stacks claims.
 */
export async function daemonMomentsTick(opts: { siteUrl: string | null; token: string | null; deviceId: string; log: (line: string) => void }): Promise<void> {
  if (ticking || !opts.siteUrl || !opts.token || !readHostRoots().length) return;
  ticking = true;
  try {
    const now = Date.now();
    if (now - lastPrune > 24 * 60 * 60_000) {
      lastPrune = now;
      const removed = pruneHostMoments(now);
      if (removed) opts.log(`[MOMENTS] removed ${removed} host moment${removed === 1 ? "" : "s"} past 30 days`);
    }
    const post = async (route: string, body: Record<string, unknown>) => {
      const resp = await fetch(`${opts.siteUrl}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: opts.token, ...body }) });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || (data && typeof data === "object" && "error" in data && !("status" in data))) throw new Error((data as any)?.error ?? `${route} answered ${resp.status}`);
      return data;
    };
    // A full claim means more are due (a bulk start): keep going for the rest of the minute.
    const until = Date.now() + 50_000;
    while ((await tickMoments({ post, deviceId: opts.deviceId, log: opts.log })).length >= EXTRACT_PARALLEL && Date.now() < until) { /* next claim */ }
  } finally {
    ticking = false;
  }
}
