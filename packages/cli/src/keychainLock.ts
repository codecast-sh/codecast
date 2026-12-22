import { entryArgv, isBunRuntime } from "./bunIsolation.js";

// securityd can stop answering even SecKeychainGetStatus. Only the child
// enters Security.framework, so a timeout can discard the entire native call.
const options = { killSignal: "SIGKILL", stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
let fake: (() => string[]) | null = null;
let pending: Promise<boolean> | undefined;
let retryAfter = 0;
let syncRetryAfter = 0;

function command(): string[] {
  if (fake) return fake();
  const runtime = process.execPath;
  const argv = isBunRuntime(runtime)
    ? entryArgv(runtime, `${import.meta.dir}/main.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`)
    : [runtime];
  return [...argv, "_worker", "keychain-status"];
}

function cached(): boolean | undefined {
  if (!fake && (process.platform !== "darwin" || typeof Bun === "undefined")) return false;
  return performance.now() < retryAfter ? true : undefined;
}

function remember(code: number | null): boolean {
  const locked = code !== 0;
  // Back off during an outage. Never reuse an unlocked result after a lock.
  retryAfter = locked ? performance.now() + 1000 : 0;
  return locked;
}

export function loginKeychainLocked(): boolean {
  const hit = cached();
  if (hit !== undefined) return hit;
  if (performance.now() < syncRetryAfter) return true;
  // The sync budget protects the loop. On a busy Mac even starting the child
  // can exceed it, so only an explicit lock can veto a longer async check.
  try {
    const { exitCode } = Bun.spawnSync(command(), { ...options, timeout: 250 });
    if (exitCode === 0 || exitCode === 36) return remember(exitCode);
  } catch {}
  syncRetryAfter = performance.now() + 1000;
  return true;
}

export function loginKeychainLockedAsync(): Promise<boolean> {
  const hit = cached();
  if (hit !== undefined) return Promise.resolve(hit);
  if (!pending) {
    pending = Promise.resolve().then(async () => {
      if (cached()) return true;
      try {
        const code = await Bun.spawn(command(), { ...options, timeout: 10_000 }).exited;
        return cached() ?? remember(code);
      } catch {
        return remember(null);
      }
    })
      .finally(() => { pending = undefined; });
  }
  return pending;
}

export function setKeychainLockProbeForTests(probe: (() => string[]) | null): void {
  fake = probe;
  syncRetryAfter = 0;
  retryAfter = 0;
}
