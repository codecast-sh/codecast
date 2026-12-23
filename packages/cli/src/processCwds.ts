import * as fs from "node:fs";

export interface ProcessCwd { pid: number; cwd: string; /** Its short name, never its arguments. */ command: string }

/** Whether this machine has a /proc to read. A test says no here, to run the lsof reading Macs use on any machine. */
export const procReading = { available: (): boolean => process.platform === "linux" };

/**
 * Linux: every process whose working directory this user may read, from /proc; null where there is no /proc, and the
 * caller asks lsof. lsof starts a process that visits every other one, and a loaded machine cut it off: the caller then
 * could not tell who worked in a tree and told a person to destroy it (ct-117206).
 */
export function procCwds(): ProcessCwd[] | null {
  if (!procReading.available()) return null;
  let pids: string[];
  try {
    fs.readlinkSync("/proc/self/cwd");
    pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  const found: ProcessCwd[] = [];
  for (const d of pids) {
    let cwd: string;
    try { cwd = fs.readlinkSync(`/proc/${d}/cwd`); } catch { continue; } // gone, or another user's
    let command = "?";
    try { command = fs.readFileSync(`/proc/${d}/comm`, "utf-8").trim() || "?"; } catch { /* gone meanwhile */ }
    found.push({ pid: Number(d), cwd, command });
  }
  return found.length ? found : null;
}
