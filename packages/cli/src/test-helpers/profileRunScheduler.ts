// A task scheduler on a fake Codex daemon side, for the tests of a trigger's run under a Codex profile.
import type { FakeCodexRunHost } from "./codexRunHost.js";
import { dir, makeScheduler, spawnTask } from "./taskSchedulerHarness.js";

export const profileTask = (id: string, extra: Record<string, unknown> = {}) => ({ ...spawnTask(id, dir), agent_type: "codex", codex_profile: "work", ...extra });

/** A scheduler on a fake daemon side. `sends` notes who was listening when each prompt went in. */
export function setup(f: FakeCodexRunHost, tasks: any[], opts: { register?: () => Promise<string | undefined>; reject?: boolean; send?: () => Promise<void>; host?: () => Promise<any> } = {}) {
  const registered: unknown[] = [];
  /** What the server was asked to withdraw, and what it says to it: `skipped` once the prompt is delivered. */
  const cancels = { asked: [] as string[], skipped: false, status: undefined as string | undefined, fails: false, error: "server down" };
  const sends: Array<{ conv: string; text: string; sender: string; clientId: string; listening: number }> = [];
  const h = makeScheduler(tasks, {
    claimResult: (t) => t,
    scheduler: {
      codexRunHost: opts.host ?? (async () => f.host),
      settleCodexRun: f.settle,
      registerRun: async (run) => { registered.push(structuredClone(run)); return opts.register ? opts.register() : "conv-run-1"; },
    },
    sync: {
      cancelPendingMessage: async (id: string) => {
        cancels.asked.push(id);
        if (cancels.fails) throw new Error(cancels.error);
        return { skipped: cancels.skipped, status: cancels.status };
      },
      sendMessageToSession: async (conv: string, text: string, sender: string, clientId: string) => {
        await opts.send?.();
        sends.push({ conv, text, sender, clientId, listening: f.events.listenerCount("turnStarted") + f.events.listenerCount("turnCompleted") });
        return opts.reject ? null : `pending-${sends.length}`;
      },
    },
  });
  return { ...h, registered, sends, cancels };
}
