// The convex program's whole typecheck before a push, shared by both push paths: deploy.sh and the dev watcher
// (gated-push.ts). Both then push with the Convex CLI's own typecheck disabled.
//
// It asks `cast check convex`, whose watcher holds the program and starts only when the memory it takes fits beside
// the machine's other watchers, evicting idle ones to make room. The CLI's own pass is a fresh whole-program tsc that
// nothing budgets: on 2026-12-21 a Land's deploy.sh started one on offload-2 beside five watchers holding 18 GB of its
// 31 GB, the host swapped for 30 minutes until the OOM killer ran, and the deploy lost the repository's lease.
// A plain tsc runs only where cast is missing. When cast is there but has no verdict (no room on this machine for the
// program: exit 2; a watcher that died: 70; a queue that stayed full: 75; a pass that outlived the wait: 124, as
// cli/src/checkOutcome.ts lists them), the machine is short of the room a typecheck needs, and a fresh tsc there is
// the load this avoids. A deploy then asks once more with --elsewhere, which has a host with room check this tree, as
// the change flow's Check does: a Land that had waited 45 minutes for its turn gave it up over three minutes in this
// machine's queue (ct-116197, Dec 22). With no verdict there either the check is red with cast's reason, and the push
// waits for a later try.
//
// As a script it exits 0 green, 1 red (the diagnostics on stdout).

import { spawn } from "node:child_process";
import { join } from "node:path";

export type CheckResult = { errors: number; diagnostics: string };

const PKG = join(import.meta.dir, "..");
const ROOT = join(PKG, "..", "..");
const FUNCTIONS = join(PKG, "convex");

function capture(cmd: string[], cwd: string, timeoutMs: number): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, stdio: ["ignore", "pipe", "inherit"], env: process.env });
    let stdout = "";
    child.stdout?.on("data", (d) => { stdout += d; });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve({ code: 127, stdout }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout }); });
  });
}

/** The exits of a `cast check` that has no verdict (above). */
const NO_VERDICT: ReadonlySet<number> = new Set([2, 70, 75, 124]);

/** `cast check`'s answer for the convex project: its JSON row, or (no row) a red result naming why it had none. Null only
 *  when cast is not installed, the one case a plain tsc answers. */
export function castCheckVerdict(code: number, stdout: string): CheckResult | null {
  if (code === 127) return null;
  let why = "";
  try {
    // A verdict is `{ project, errors, diagnostics }`; a pass cast could not run is `{ project, error, kind }`
    // (checkCommand.ts), whose error is the reason this check is red.
    const rows = JSON.parse(stdout) as Array<Partial<CheckResult> & { project?: string; error?: string; kind?: string }>;
    const row = rows.find((r) => r.project === "convex") ?? rows[0];
    if (row && typeof row.errors === "number") return { errors: row.errors, diagnostics: row.diagnostics ?? "" };
    if (row?.error) why = `${row.kind ? `${row.kind}, ` : ""}${row.error}`;
  } catch { why = stdout.trim().split("\n").slice(-3).join(" "); }
  why = why.slice(0, 400);
  return { errors: 1, diagnostics: `cast check convex gave no verdict (exit ${code}${why ? `: ${why}` : ""}); not running a fresh tsc beside it on a machine short of room, so try again once it has room` };
}

/** `o.elsewhere`: with no verdict on this machine, ask a host with room (a deploy, whose tree is what it pushes). */
export async function typecheck(o: { elsewhere?: boolean } = {}, run = capture): Promise<CheckResult> {
  const viaCast = await run(["cast", "check", "convex", "--json"], ROOT, 10 * 60_000);
  const verdict = castCheckVerdict(viaCast.code, viaCast.stdout);
  if (verdict && o.elsewhere && NO_VERDICT.has(viaCast.code)) {
    // Text, since --json keeps cast to this machine's own answer. Its exit is the verdict, its stdout the diagnostics.
    const there = await run(["cast", "check", "convex", "--elsewhere"], ROOT, 25 * 60_000);
    if (there.code === 0) return { errors: 0, diagnostics: "" };
    if (there.code === 1 && there.stdout.trim()) return { errors: 1, diagnostics: there.stdout.trimEnd() };
  }
  if (verdict) return verdict;
  const tsc = await run([join(PKG, "node_modules", ".bin", "tsc"), "--noEmit", "-p", join(FUNCTIONS, "tsconfig.json")], PKG, 10 * 60_000);
  return { errors: tsc.code === 0 ? 0 : 1, diagnostics: tsc.stdout };
}

if (import.meta.main) {
  const r = await typecheck({ elsewhere: true });
  if (r.errors) process.stdout.write(`${r.diagnostics}\n`);
  process.exit(r.errors ? 1 : 0);
}
