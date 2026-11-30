// `cast spawn --subagent [parent]`: commander reads the next bare word as the
// parent, so `cast spawn --subagent "audit the auth flow"` spent the task on
// the parent and failed with "missing required argument 'prompts'". A session
// id is one word; a value with whitespace (or the stdin marker `-`) is a task,
// so it goes back in front of the prompts and the worker nests under the
// session running the command.
//
// The program's preAction hook expands '-' values before the action runs, but
// it saw this one as the parent, not as a prompt. So a recovered '-' is
// expanded here, or the worker's whole task would be the literal "-".

import { expandStdinArgs } from "./sendBody.js";

export function recoverSwallowedPrompt(
  prompts: string[] | undefined,
  subagent: unknown,
  readStdin?: () => string,
): { prompts: string[]; subagent: unknown } {
  if (typeof subagent === "string" && (/\s/.test(subagent) || subagent === "-")) {
    const recovered = [subagent, ...(prompts ?? [])];
    return { prompts: subagent === "-" ? expandStdinArgs(recovered, readStdin) : recovered, subagent: true };
  }
  return { prompts: prompts ?? [], subagent };
}

// The machine a spawn names. A worker runs beside its spawner's checkout, so
// when its folder is on this machine, it names this machine. Left unnamed, the
// server routes by path, which can't place a folder no machine lists as a
// project root (a /tmp scratch worktree), and the start goes to whichever
// daemon claims it first, on a machine without the folder.
export function spawnStartDevice(opts: {
  device?: string;
  worker: boolean;
  cloud: boolean;
  folderHere: boolean;
  thisDevice: string;
}): string | undefined {
  if (opts.device) return opts.device;
  return opts.worker && !opts.cloud && opts.folderHere ? opts.thisDevice : undefined;
}
