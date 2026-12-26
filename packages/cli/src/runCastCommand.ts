// One `cast` command as a child process, with its output and a time limit (daemon.ts).
import { spawn } from "node:child_process";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { resolveCastInvocation } from "./castInvocation.js";

export function runCastCommand(
  args: string[],
  opts: { timeoutMs?: number; killGroup?: boolean; env?: Record<string, string>; cwd?: string; inheritEnv?: boolean; onStdoutLine?: (line: string) => void; onOutput?: (chunk: string) => void } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  // Each complete stdout line as it arrives, for a caller following the
  // child's progress; the whole output still comes back at exit.
  let partial = "";
  const takeLines = (chunk: string) => {
    if (!opts.onStdoutLine) return;
    partial += chunk;
    const lines = partial.split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) { try { opts.onStdoutLine(line); } catch { /* a watcher's failure is not the child's */ } }
  };
  const { cmd, prefixArgs } = resolveCastInvocation();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, [...prefixArgs, ...args], {
        // The daemon's launchd PATH has no node/bun/homebrew; the cast shim and
        // anything it execs (a browser driver, claude) need the agent PATH.
        env: { ...(opts.inheritEnv === false ? {} : process.env), ...opts.env, PATH: agentSpawnPath() },
        stdio: ["ignore", "pipe", "pipe"],
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        // killGroup: the child leads its own process group so the cap can
        // take its grandchildren with it (an `ssh -N` forward survives its
        // parent's SIGKILL and would hold the host awake otherwise). Such a
        // child also outlives a daemon death, but only until its own
        // deadline (BROWSER_SYNC_CARRY_DEADLINE_MS), which closes the forward.
        ...(opts.killGroup ? { detached: true } : {}),
      });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err) });
      return;
    }
    const timer = setTimeout(() => {
      if (opts.killGroup && child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ } }
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }, timeoutMs);
    child.stdout?.on("data", (d) => { const s = d.toString(); stdout += s; takeLines(s); opts.onOutput?.(s); });
    child.stderr?.on("data", (d) => { const s = d.toString(); stderr += s; opts.onOutput?.(s); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${String(err)}` });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
