import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "./proc.js";

// ── Is a Claude session's process alive? ────────────────────────────────────
// Claude Code registers each live process in <config dir>/sessions/<pid>.json
// with the session it runs now and its start (`procStart`: `ps lstart` read in
// UTC on macOS, the start field of /proc/<pid>/stat in clock ticks on Linux).
// The file can outlive its process (a SIGKILLed parent left one behind
// in the pl-1134 spike), and a pid is reused, so the process counts only while
// the pid is alive and still has that start. A start that cannot be read is taken
// as a match: the callers hold work back while a session runs, and wrongly
// holding costs a wait where wrongly releasing starts a second copy.
export interface ProcessProbe {
  alive(pid: number): boolean;
  /** Whether a process with this pid exists, a process of another user (EPERM on a signal) included. The cleanup of a deleted temporary session asks this one: a Claude of another user (sudo, a shared HOME) is alive to it, and the start time tells a reused pid. Absent: `alive`. */
  exists?(pid: number): boolean;
  /** The process's start in the form `registered` has (clock ticks, or `ps lstart` in UTC), or null when the system could not say. */
  startOf(pid: number, registered: string): string | null;
  /** This process's pid namespace (`pid:[4026531836]` from /proc/self/ns/pid), or null where there is none to read. */
  pidNamespace?(): string | null;
}

const ownPidNamespace = (): string | null => {
  try {
    return fs.readlinkSync("/proc/self/ns/pid");
  } catch {
    return null;
  }
};

const liveProcessProbe: ProcessProbe = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false; // ESRCH, or EPERM: another user's process under a reused pid
    }
  },
  exists(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "EPERM";
    }
  },
  startOf(pid, registered) {
    try {
      // Field 22, counted after the command name, which may hold spaces and parentheses.
      if (/^\d+$/.test(registered)) return fs.readFileSync(`/proc/${pid}/stat`, "utf-8").split(") ").pop()!.split(" ")[19] ?? null;
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf-8",
        timeout: 3000,
        env: { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" },
      }) as string;
      return out.trim() || null;
    } catch {
      return null;
    }
  },
  pidNamespace: ownPidNamespace,
};

const sameStart = (a: string, b: string) => a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");

export function claudeSessionProcessAlive(sessionsDir: string, sessionId: string, probe: ProcessProbe = liveProcessProbe): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir);
  } catch {
    return false;
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let reg: { pid?: unknown; sessionId?: unknown; procStart?: unknown };
    try {
      reg = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), "utf-8"));
    } catch {
      continue;
    }
    if (reg.sessionId !== sessionId || typeof reg.pid !== "number" || !probe.alive(reg.pid)) continue;
    if (typeof reg.procStart !== "string") return true;
    const start = probe.startOf(reg.pid, reg.procStart);
    if (start === null || sameStart(start, reg.procStart)) return true;
  }
  return false;
}

/** What the cleanup of a deleted temporary session needs to know: a live process of the session, none, or that it cannot be told.
 *  Only a `sessions` folder that is not there (ENOENT) means none. A folder that cannot be listed is unknown, and so is a
 *  `<pid>.json` that cannot be read or parsed while the pid in its name is alive (a registration being written, or a file
 *  from a Claude that is up): a dead pid in the name makes one broken old file mean nothing, so it does not hold every session
 *  for good. A process of another user (EPERM on a signal) is alive, and its start time decides whether the pid is the registered one's. A registration of a Claude in another pid namespace (a container that shares the config dir) is unknown too, since
 *  its pid means nothing here. `claudeSessionProcessAlive` keeps its answers for its other callers, which hold work back and fail open. */
export function claudeSessionProcessState(sessionsDir: string, sessionId: string, probe: ProcessProbe = liveProcessProbe): "alive" | "none" | "unknown" {
  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "none" : "unknown";
  }
  let unknown = false;
  const exists = (pid: number) => (probe.exists ?? probe.alive).call(probe, pid);
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let reg: { pid?: unknown; sessionId?: unknown; procStart?: unknown; pidDomain?: unknown } | null = null;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), "utf-8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) reg = parsed;
    } catch { /* unreadable: decided below */ }
    const namedPid = Number.parseInt(name, 10);
    if (!reg) {
      if (exists(namedPid)) unknown = true;
      continue;
    }
    // A registration that names no session (the field is missing, or is not a string) may belong to any session: while its process runs, nothing can be said.
    if (typeof reg.sessionId !== "string") {
      if (exists(typeof reg.pid === "number" ? reg.pid : namedPid)) unknown = true;
      continue;
    }
    if (reg.sessionId !== sessionId) continue;
    if (foreignPidNamespace(reg.pidDomain, probe)) {
      unknown = true;
      continue;
    }
    // A registration with no numeric pid is read by the pid in its file name, as the one without a session is.
    const pid = typeof reg.pid === "number" ? reg.pid : namedPid;
    if (!exists(pid)) continue;
    if (typeof reg.procStart !== "string") return "alive";
    const start = probe.startOf(pid, reg.procStart);
    if (start === null || sameStart(start, reg.procStart)) return "alive";
  }
  return unknown ? "unknown" : "none";
}

/** True when the registration's pid belongs to a pid namespace other than ours, or one we cannot compare with. A `pidDomain`
 *  without a `pid:[N]` part (macOS) says nothing about namespaces. */
function foreignPidNamespace(pidDomain: unknown, probe: ProcessProbe): boolean {
  if (typeof pidDomain !== "string") return false;
  const registered = /pid:\[\d+\]/.exec(pidDomain)?.[0];
  if (!registered) return false;
  const own = probe.pidNamespace?.() ?? null;
  return own !== registered;
}
