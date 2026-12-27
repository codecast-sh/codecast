// When a process started, as one comparable string: what tells a lock's holder from a stranger the OS has since given
// its pid. Linux reads /proc (no child process, so a waiter may ask on every try); elsewhere ps is asked, and an answer
// stands for a while, since a pid is not reused within moments of its process ending.
import * as fs from "node:fs";
import { spawnSync } from "./proc.js";

const KEEP_MS = 15_000;
const asked = new Map<number, { at: number; start: string | null }>();

/** The kernel's start tick of `pid` and the boot it counts from, or null when /proc does not say. */
function procStart(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    // The command name sits in parentheses and may hold spaces and parentheses of its own: fields count from the last one.
    const tick = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return tick ? `${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim()}:${tick}` : null;
  } catch {
    return null;
  }
}

/** `ps`'s word for when `pid` started. It prints local time in the caller's language: both are fixed, or a trip or
 *  summer time would make a live holder read as a stranger. */
export function psStart(pid: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, env: { ...env, LC_ALL: "C", TZ: "UTC" } });
  return (out.stdout ?? "").trim() || null;
}

/** When `pid` started, or null when nothing says (it is gone, or ps did not answer). */
export function processStartOf(pid: number, now = Date.now()): string | null {
  if (process.platform === "linux") return procStart(pid);
  const known = asked.get(pid);
  if (known && now - known.at < KEEP_MS) return known.start;
  const start = psStart(pid);
  asked.set(pid, { at: now, start });
  return start;
}
