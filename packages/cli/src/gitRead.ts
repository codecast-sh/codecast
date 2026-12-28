/** Git reads that judge a repository: they change nothing in it, and take a long list on stdin. */

import { spawn } from "./proc.js";

export function gitBuffer(cwd: string, args: string[], o: { input?: string | Buffer; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<Buffer> {
  // Reading a tree never writes its index or starts a file watcher, and a hook's GIT_DIR must not point elsewhere.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"]) delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], { env: { ...env, ...o.env }, stdio: ["pipe", "pipe", "pipe"], timeout: o.timeoutMs ?? 300_000 });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on("data", (d: Buffer) => out.push(d));
    child.stderr!.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git ${args[0]}: ${Buffer.concat(err).toString().trim().split("\n").pop() || `exit ${code}`}`)));
    child.stdin!.on("error", () => { /* it exited before reading: its status answers */ });
    child.stdin!.end(o.input ?? "");
  });
}

/** gitBuffer's output as text, trimmed. */
export const gitRead = async (cwd: string, args: string[], o: Parameters<typeof gitBuffer>[2] = {}) => (await gitBuffer(cwd, args, o)).toString("utf-8").trim();
