import * as fs from "node:fs";
import * as os from "node:os";
import { anonymousBytes, osReserve, serviceDir, sliceDir } from "./memoryScope.js";
import { agentBinaryFromPsRow } from "./sessionProcessMatcher.js";

function read(file: string) {
  try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
}

// A launcher and its native binary (or an SDK host and its child) are one
// session. A shared Codex server is permanent service overhead.
export function oldSessions(dir: string, proc = "/proc") {
  const members = read(dir + "/cgroup.procs");
  if (!members) return null;
  const parents = new Map<number, number>();
  const sessions = new Set<number>();
  for (const pid of members.split("\n").map(Number)) {
    const path = proc + "/" + pid;
    const stat = read(path + "/stat");
    if (!stat) {
      if (fs.existsSync(path)) return null;
      continue;
    }
    const end = stat.lastIndexOf(")");
    parents.set(pid, Number(stat.slice(end + 2).split(" ")[1]));
    const args = read(path + "/cmdline").split("\0");
    const client = agentBinaryFromPsRow(stat.slice(stat.indexOf("(") + 1, end), args.slice(0, 2).join(" "));
    if (client === "codex" && args.includes("app-server")) continue;
    if (client || args.slice(1, 4).includes("_claude-sdk-host")) sessions.add(pid);
  }
  let count = 0;
  for (const pid of sessions) {
    let parent = parents.get(pid);
    while (parent && !sessions.has(parent)) parent = parents.get(parent);
    if (!parent) count++;
  }
  return count;
}

export function memoryReport() {
  if (process.platform !== "linux" || !fs.existsSync(serviceDir)) return;
  const usage = (dir: string) => ({
    anon: anonymousBytes(dir), current: Number(read(dir + "/memory.current")),
    max: Number(read(dir + "/memory.max")) || null,
  });
  const service = usage(serviceDir);
  const slice = usage(sliceDir);
  const ram = os.totalmem();
  return { host: os.hostname(), service, slice, oldSessions: oldSessions(serviceDir),
    serviceBudget: slice.max ? Math.floor(ram - osReserve(ram) - slice.max) : null };
}
