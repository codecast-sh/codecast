// A Web Locks manager for one JS context. Hermes has no navigator.locks, and
// without one the shared engine cannot tell which outbox owners are alive: it
// falls back to a lock-less mode the engine's soak never runs, in which a row an
// earlier launch parked is never sent after a relaunch (RC35 phone check). The
// app has a single JS context (its share, widget and notification extensions
// are native and never open the outbox), so a lock held here is held by this
// launch, and every owner an earlier launch left is dead.
//
// Only what the engine's outbox uses is supported: exclusive locks, ifAvailable,
// a lock held until the callback's promise settles, and query(). Anything else
// throws, so a web path that reaches it on the phone fails where it is called.

type LockGrant = { name: string; mode: "exclusive" };
type LockCallback = (lock: LockGrant | null) => unknown;
type LockOptions = { mode?: string; ifAvailable?: boolean; steal?: boolean; signal?: unknown };
type Waiter = { name: string; run: () => void };

export class ProcessLockManager {
  private held = new Set<string>();
  private waiting: Waiter[] = [];

  request(name: string, optionsOrCallback: LockOptions | LockCallback, maybeCallback?: LockCallback): Promise<unknown> {
    const options: LockOptions = typeof optionsOrCallback === "function" ? {} : optionsOrCallback ?? {};
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    if (typeof callback !== "function") return Promise.reject(new TypeError("navigator.locks.request needs a callback"));
    const unsupported = this.unsupported(options);
    if (unsupported) return Promise.reject(new Error(`navigator.locks (phone): ${unsupported} is not supported`));
    if (this.held.has(name)) {
      if (options.ifAvailable) return Promise.resolve().then(() => callback(null));
      return new Promise((resolve, reject) => {
        this.waiting.push({ name, run: () => this.grant(name, callback).then(resolve, reject) });
      });
    }
    return this.grant(name, callback);
  }

  query(): Promise<{ held: LockGrant[]; pending: LockGrant[] }> {
    return Promise.resolve({
      held: [...this.held].map((name) => ({ name, mode: "exclusive" as const })),
      pending: this.waiting.map((w) => ({ name: w.name, mode: "exclusive" as const })),
    });
  }

  private unsupported(options: LockOptions): string | null {
    if (options.mode !== undefined && options.mode !== "exclusive") return `mode "${options.mode}"`;
    if (options.steal) return "steal";
    if (options.signal !== undefined) return "signal";
    return null;
  }

  // Held from the moment it is granted until the callback's result settles.
  private grant(name: string, callback: LockCallback): Promise<unknown> {
    this.held.add(name);
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(callback({ name, mode: "exclusive" }));
    } catch (error) {
      result = Promise.reject(error);
    }
    const release = () => {
      this.held.delete(name);
      const next = this.waiting.findIndex((w) => w.name === name);
      if (next >= 0) this.waiting.splice(next, 1)[0]!.run();
    };
    return result.then(
      (value) => { release(); return value; },
      (error) => { release(); throw error; },
    );
  }
}

/** Installs the manager as navigator.locks when the runtime has none. */
export function installProcessLocks(target: any = globalThis): void {
  const nav = target.navigator ?? (target.navigator = {});
  if (nav.locks && typeof nav.locks.request === "function") return;
  Object.defineProperty(nav, "locks", { value: new ProcessLockManager(), configurable: true, enumerable: true });
}
