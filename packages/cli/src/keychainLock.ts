import { entryArgv, isBunRuntime } from "./bunIsolation.js";

// securityd can stop answering even SecKeychainGetStatus. Only the child
// enters Security.framework, so a timeout can discard the entire native call.
const options = { timeout: 250, killSignal: "SIGKILL", stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
let fake: (() => string[]) | null = null;
let pending: Promise<boolean> | undefined;
let retryAfter = 0;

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
  // A synchronous caller cannot wait on a promise scheduled on its own loop.
  // It may run alongside one async check. A refusal wins over a late success.
  try {
    return remember(Bun.spawnSync(command(), options).exitCode);
  } catch {
    return remember(null);
  }
}

export function loginKeychainLockedAsync(): Promise<boolean> {
  const hit = cached();
  if (hit !== undefined) return Promise.resolve(hit);
  if (!pending) {
    pending = Promise.resolve().then(async () => {
      if (cached()) return true;
      try {
        const code = await Bun.spawn(command(), options).exited;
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
  retryAfter = 0;
}
