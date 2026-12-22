import * as fs from "node:fs";
import * as os from "node:os";
import { anonymousBytes, fullSlice, osReserve, readKernelFile, readProcess, serviceDir, sliceDir } from "./memoryScope.js";

// A launcher and its native binary (or an SDK host and its child) are one
// session. A shared Codex server is permanent service overhead.
export function oldSessions(dir: string, proc = "/proc") {
  const members = readKernelFile(dir + "/cgroup.procs");
  if (!members) return null;
  const parents = new Map<number, number>();
  const sessions = new Set<number>();
  for (const pid of members.split("\n").map(Number)) {
    const found = readProcess(pid, proc);
    if (!found) {
      if (fs.existsSync(proc + "/" + pid)) return null;
      continue;
    }
    const { parent, args, client } = found;
    parents.set(pid, parent);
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
    anon: anonymousBytes(dir), current: Number(readKernelFile(dir + "/memory.current")),
    max: Number(readKernelFile(dir + "/memory.max")) || null,
  });
  const service = usage(serviceDir);
  const slice = usage(sliceDir);
  const ram = os.totalmem();
  return { host: os.hostname(), service, slice, oldSessions: oldSessions(serviceDir),
    serviceBudget: slice.max ? Math.floor(ram - osReserve(ram) - fullSlice(ram, slice.max)) : null };
}
