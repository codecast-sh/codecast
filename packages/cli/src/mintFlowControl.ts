import { oauthApprovalCode } from "@codecast/shared/contracts";
import { pasteTextIntoPane, type TmuxExec } from "./tmuxPaste.js";

/** One browser sign-in at a time on a pane (the mint's and the login's): starts and endings queue, and a superseded attempt ends nothing. */
export class MintFlowControl {
  generation = 0;
  startedAt: number | undefined;
  active = false;
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => {});
    return next;
  }

  begin(startedAt: number | undefined, force: boolean): number | null {
    if (startedAt !== undefined && this.startedAt !== undefined && startedAt <= this.startedAt) return null;
    if (this.active && !force) return null;
    this.startedAt = startedAt;
    this.active = true;
    return ++this.generation;
  }

  cancel(startedAt: number): boolean {
    if (this.startedAt !== undefined && this.startedAt > startedAt) return false;
    this.startedAt = startedAt;
    ++this.generation;
    this.active = false;
    return true;
  }

  current(generation: number): boolean {
    return this.active && generation === this.generation;
  }

  /** `work` in the queue, so no newer attempt starts beneath it; undefined, and not run, once one has. */
  whileCurrent<T>(generation: number, work: () => Promise<T>): Promise<T | undefined> {
    return this.run(async () => this.current(generation) ? work() : undefined);
  }

  /** Frees the slot when the attempt's watcher ends, however it ends, unless a newer attempt holds it. `ended` cleans up after it first. */
  supervise(generation: number, watching: Promise<void>, failed: (reason: string) => void, ended?: () => void): void {
    void watching
      .catch((err) => failed(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        if (!this.current(generation)) return;
        try { ended?.(); } finally { this.active = false; }
      });
  }
}

/** Type a pasted approval code into a sign-in pane waiting at "Paste code here if prompted >" (login and mint alike). */
export async function submitApprovalCode(exec: TmuxExec, target: string, value: string): Promise<void> {
  const code = oauthApprovalCode(value);
  await pasteTextIntoPane(async args => {
    if (args[0] === "send-keys") throw new Error("Could not send approval code. Try again.");
    return exec(args);
  }, target, code, false);
  await exec(["send-keys", "-t", target, "Enter"]);
}
