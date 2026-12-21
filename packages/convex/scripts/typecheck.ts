// The convex program's whole typecheck before a push, shared by both push paths: deploy.sh and the dev watcher
// (gated-push.ts). Both then push with the Convex CLI's own typecheck disabled.
//
// It asks `cast check convex`, whose watcher holds the program and starts only when the memory it takes fits beside
// the machine's other watchers, evicting idle ones to make room. The CLI's own pass is a fresh whole-program tsc that
// nothing budgets: on 2026-12-21 a Land's deploy.sh started one on offload-2 beside five watchers holding 18 GB of its
// 31 GB, the host swapped for 30 minutes until the OOM killer ran, and the deploy lost the repository's lease.
// A plain tsc runs only where cast is missing or gives no answer.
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

/** `cast check` answers for a project as a JSON row; anything else (no cast, no row) leaves the answer to tsc. */
export function castCheckVerdict(code: number, stdout: string): CheckResult | null {
  if (code === 127) return null;
  try {
    const rows = JSON.parse(stdout) as Array<CheckResult & { project?: string }>;
    const row = rows.find((r) => r.project === "convex") ?? rows[0];
    if (row && typeof row.errors === "number") return { errors: row.errors, diagnostics: row.diagnostics ?? "" };
  } catch { /* not an answer */ }
  return null;
}

export async function typecheck(): Promise<CheckResult> {
  const viaCast = await capture(["cast", "check", "convex", "--json"], ROOT, 10 * 60_000);
  const verdict = castCheckVerdict(viaCast.code, viaCast.stdout);
  if (verdict) return verdict;
  const tsc = await capture([join(PKG, "node_modules", ".bin", "tsc"), "--noEmit", "-p", join(FUNCTIONS, "tsconfig.json")], PKG, 10 * 60_000);
  return { errors: tsc.code === 0 ? 0 : 1, diagnostics: tsc.stdout };
}

if (import.meta.main) {
  const r = await typecheck();
  if (r.errors) process.stdout.write(`${r.diagnostics}\n`);
  process.exit(r.errors ? 1 : 0);
}
