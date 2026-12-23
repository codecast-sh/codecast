// The convex program's whole typecheck before a push, shared by both push paths: deploy.sh and the dev watcher
// (gated-push.ts). Both then push with the Convex CLI's own typecheck disabled. deploy.sh skips it for a clean tree at
// the commit a Land's CI passed (CAST_LANDING_CI_SHA there).
//
// It asks `cast check convex`, whose watcher holds the program and starts only when the memory it takes fits beside
// the machine's other watchers, evicting idle ones to make room. The CLI's own pass is a fresh whole-program tsc that
// nothing budgets: on 2026-12-21 a Land's deploy.sh started one on offload-2 beside five watchers holding 18 GB of its
// 31 GB, the host swapped for 30 minutes until the OOM killer ran, and the deploy lost the repository's lease.
// A native bun check runs only where cast is missing. When cast is there but has no verdict (no room on this machine for the
// program: exit 2; a watcher that died: 70; a queue that stayed full: 75; a pass that outlived the wait: 124, as
// cli/src/checkOutcome.ts lists them), the machine is short of the room a typecheck needs, and a fresh tsc there is
// the load this avoids. A deploy asks with --elsewhere, as the change flow's Check does: with no verdict here, a host
// with room checks this tree, and its verdict is the answer. A Land that had waited 45 minutes for its turn gave it up
// over three minutes in this machine's queue (ct-116197, Dec 22). A machine with no host to ask is left with its own
// queue, which empties as its passes finish, so a full queue is asked again for BUSY_WAIT_MS (ct-116277, the same day).
// With no verdict anywhere the check is red with cast's reason, and the push waits for a later try.
//
// As a script it exits 0 green, 1 red (the diagnostics on stdout).

import { spawn } from "node:child_process";
import { join } from "node:path";

export type CheckResult = { errors: number; diagnostics: string };

const PKG = join(import.meta.dir, "..");
const ROOT = join(PKG, "..", "..");
const FUNCTIONS = join(PKG, "convex");

/** The longest a deploy's ask may take: `--elsewhere` waits up to 20 minutes here (checkElsewhere.ts PROJECT_WAIT_MS), then
 *  up to 20 on hosts (ELSEWHERE_BUDGET_S), and says itself why neither answered. */
const ELSEWHERE_ASK_MS = 45 * 60_000;
/** What a command stopped at its time limit exits with, as cast's own pass past its wait does: no verdict. */
const TIMED_OUT = 124;
/** What cast exits with for a full queue, and also for a stale answer, a held lock, a slow pass with no host to take it, and
 *  errors that only name what exists on disk. Only its JSON says which. */
const NO_VERDICT_YET = 75;
/** How long a deploy keeps asking this machine while its queue is full. */
export const BUSY_WAIT_MS = 15 * 60_000;

type Answer = { code: number; stdout: string };
type Clock = { now: () => number; sleep: (ms: number) => Promise<unknown> };
const CLOCK: Clock = { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** A command's exit and stdout. One stopped at `timeoutMs` answers TIMED_OUT at once with no output: what it had printed,
 *  or a child it leaves prints later, is not its answer. */
export function capture(cmd: string[], cwd: string, timeoutMs: number): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, stdio: ["ignore", "pipe", "inherit"], env: process.env });
    let stdout = "";
    child.stdout?.on("data", (d) => { stdout += d; });
    const timer = setTimeout(() => { child.kill("SIGTERM"); child.stdout?.destroy(); resolve({ code: TIMED_OUT, stdout: "" }); }, timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve({ code: 127, stdout }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout }); });
  });
}

/** The convex row of `cast check --json`: a verdict is `{ project, errors, diagnostics }`; a pass cast could not run is
 *  `{ project, error, kind }` (checkCommand.ts). Throws when cast printed no JSON. */
function convexRow(stdout: string): (Partial<CheckResult> & { error?: string; kind?: string }) | undefined {
  const rows = JSON.parse(stdout) as Array<Partial<CheckResult> & { project?: string; error?: string; kind?: string }>;
  return rows.find((r) => r.project === "convex") ?? rows[0];
}

const queueFull = (stdout: string): boolean => {
  try { return convexRow(stdout)?.kind === "busy"; } catch { return false; }
};

/** `cast check`'s answer for the convex project: its JSON row, or (no row) a red result naming why it had none. Null only
 *  when cast is not installed, the one case a standalone native check answers. */
export function castCheckVerdict(code: number, stdout: string): CheckResult | null {
  if (code === 127) return null;
  let why = "";
  try {
    const row = convexRow(stdout);
    if (row && typeof row.errors === "number") return { errors: row.errors, diagnostics: row.diagnostics ?? "" };
    if (row?.error) why = `${row.kind ? `${row.kind}, ` : ""}${row.error}`;
  } catch { why = stdout.trim().split("\n").slice(-3).join(" "); }
  why = why.slice(0, 400);
  return { errors: 1, diagnostics: `cast check convex gave no verdict (exit ${code}${why ? `: ${why}` : ""}); not running a fresh tsc beside it on a machine short of room, so try again once it has room` };
}

/** `o.elsewhere`: with no verdict on this machine, take a host's (a deploy, whose tree is what it pushes). */
export async function typecheck(o: { elsewhere?: boolean; askMs?: number } = {}, run: typeof capture = capture, clock = CLOCK): Promise<CheckResult> {
  const askMs = o.askMs ?? ELSEWHERE_ASK_MS;
  const askHere = (ms: number) => run(["cast", "check", "convex", "--json"], ROOT, ms);
  if (o.elsewhere) {
    // Text, since --json keeps cast to this machine's own answer: its exit is the verdict, its stdout the diagnostics.
    const r = await run(["cast", "check", "convex", "--elsewhere"], ROOT, askMs);
    if (r.code === 0) return { errors: 0, diagnostics: "" };
    if (r.code === 1 && r.stdout.trim()) return { errors: 1, diagnostics: r.stdout.trimEnd() };
    if (r.code === NO_VERDICT_YET) {
      // The hosts have had their time, so this machine's queue is what is left. Asked as JSON, which names the reason: only
      // a full queue is asked again, and any other answer, a verdict included, is final.
      const until = clock.now() + BUSY_WAIT_MS;
      let here: Answer = await askHere(askMs);
      while (queueFull(here.stdout) && clock.now() < until) {
        console.error("the typecheck queue is still full; asking again");
        await clock.sleep(5_000);
        here = await askHere(askMs);
      }
      return castCheckVerdict(here.code, here.stdout) ?? castCheckVerdict(r.code, "")!;
    }
    // An older cast refuses the option (1, saying nothing on stdout), and a machine without cast has 127: both go on below.
    if (r.code !== 1 && r.code !== 127) return castCheckVerdict(r.code, "")!;
  }
  const viaCast = await askHere(10 * 60_000);
  const verdict = castCheckVerdict(viaCast.code, viaCast.stdout);
  if (verdict) return verdict;
  const native = await run(["bun", "check", "--no-script", "--no-pretty", "--all", "--threads", "4", "--incremental", "-p", join(FUNCTIONS, "tsconfig.json")], PKG, 10 * 60_000);
  return { errors: native.code === 0 ? 0 : 1, diagnostics: native.code === TIMED_OUT ? "bun check did not finish in 10 minutes" : native.stdout || (native.code === 0 ? "" : `bun check failed (exit ${native.code}); Bun 1.5.0 or newer is required`) };
}

if (import.meta.main) {
  const r = await typecheck({ elsewhere: true });
  if (r.errors) process.stdout.write(`${r.diagnostics}\n`);
  process.exit(r.errors ? 1 : 0);
}
