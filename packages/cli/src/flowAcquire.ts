// What `cast flow run` says when it could not make a change's worktree (flowCommand.ts).
/**
 * Why `cast ws acquire --json` left no worktree to run in, in words. A
 * worktree whose contract failed prints its JSON and exits 2: the failed
 * checks are the reason, and the worktree stays, broken, until it is healed.
 */
export function acquireFailureLine(worktree: string, out: string, err: string): string {
  const last = out.trim().split("\n").pop() ?? "";
  let ws: { state?: string; contract?: { failures?: Array<{ name: string; reason?: string }>; warnings?: Array<{ name: string; reason?: string }> } | null } | null = null;
  try {
    ws = last.startsWith("{") ? JSON.parse(last) : null;
  } catch {}
  if (ws?.state === "broken") {
    const checks = ws.contract?.failures?.length ? ws.contract.failures : ws.contract?.warnings ?? [];
    const why = checks.map((c) => `${c.name}${c.reason ? `: ${c.reason}` : ""}`).join("; ");
    return `The worktree ${worktree} for the change is broken${why ? ` (${why})` : ""}. Repair it with cast ws heal ${worktree}, or remove it with cast ws destroy ${worktree}, then run this again.`;
  }
  return `Could not make the worktree for the change: ${(err || out).trim().split("\n").pop()}`;
}

/**
 * A child `cast` as flowCommand's cast() reports it. A spawn that never started (no such binary on PATH, or a
 * compiled CLI's own path) has no exit status and no output, only `error`: its reason is the line, not an empty
 * one (ct-98253).
 */
export function castResult(r: { status: number | null; stdout?: string | null; stderr?: string | null; error?: Error }): { code: number; out: string; err: string } {
  return { code: r.status ?? 1, out: r.stdout ?? "", err: [r.stderr, r.error?.message].filter(Boolean).join("\n") };
}

/**
 * How long `cast flow run` waits for its worktree. Union's three installs take a few minutes on a Mac; a wait for a
 * place in the machine's materialize slot comes on top. An acquire that never returned held a run's start for 48
 * minutes and more with nothing said (ct-112040).
 */
export const ACQUIRE_WAIT_MS = 20 * 60_000;

/** A child acquire as acquireWithin reports it: castResult's fields, and `stopped` when it ran out of its wait. */
export type AcquireRun = { code: number; out: string; err: string; stopped?: { afterMs: number; doing: string | null } };

/**
 * Run `cast <args>` (a `ws acquire`; `castArgv` replaces this CLI's own invocation) and wait at most `waitMs`. Past it the
 * acquire and every process under it are stopped (killProcessTree), and `stopped.doing` is the last line it printed on
 * stderr: the step it announced (`acquire: running setup install ...`, workspace/cli.ts) or the slot it was waiting
 * for (materializeSlot.ts). An acquire that exited is read once its output drains, or two seconds on (childDone).
 */
export async function acquireWithin(args: string[], cwd: string, opts: { waitMs?: number; castArgv?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<AcquireRun> {
  const { childDone, lastErrorLine, spawn } = await import("./proc.js");
  const { resolveCastInvocation } = await import("./castInvocation.js");
  const own = resolveCastInvocation();
  const [cmd, ...prefix] = opts.castArgv ?? [own.cmd, ...own.prefixArgs];
  const waitMs = opts.waitMs ?? ACQUIRE_WAIT_MS;
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let stopped: AcquireRun["stopped"];
    let done = false;
    const finish = (r: { code: number; out: string; err: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(stopped ? { ...r, stopped } : r);
    };
    const child = spawn(cmd, [...prefix, ...args], { cwd, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { err += d.toString(); });
    const timer = setTimeout(() => {
      stopped = { afterMs: waitMs, doing: lastErrorLine(err) || null };
      void stopTree(child.pid);
    }, waitMs);
    childDone(child).then(
      (code) => finish({ code: code ?? 1, out, err }),
      (e: Error) => finish(castResult({ status: null, stdout: out, stderr: err, error: e })),
    );
  });
}

async function stopTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  const { descendantRows, killProcessTree, snapshotProcessTableAsync } = await import("./processTable.js");
  const table = await snapshotProcessTableAsync({ timeout: 10_000 }).catch(() => []);
  const root = table.find((r) => r.pid === pid);
  // Descendants first, so none is left to be re-parented while its parent goes.
  const rows = [...descendantRows(table, pid).reverse(), ...(root ? [root] : [])];
  if (rows.length) await killProcessTree(rows);
  else { try { process.kill(pid, "SIGKILL"); } catch {} }
}

/** What `cast flow run` says when its worktree's acquire ran out of its wait: how long, and what it was doing. */
export function acquireStoppedLine(worktree: string, stopped: NonNullable<AcquireRun["stopped"]>): string {
  const minutes = Math.round(stopped.afterMs / 60_000);
  const waited = minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.round(stopped.afterMs / 1000)} seconds`;
  const doing = stopped.doing?.replace(/^acquire:\s*/, "");
  return `Could not make the worktree ${worktree} for the change: cast ws acquire was still ${doing ? `at "${doing}"` : "running and said nothing"} after ${waited}, so it was stopped and no run started. Run this again to retry; it takes over what the stopped acquire left.`;
}
