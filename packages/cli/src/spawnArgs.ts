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

// The machine a spawn names when its folder is on this machine. A worker runs
// beside its spawner's checkout, and a folder outside home (a /tmp scratch
// worktree) exists only here. Left unnamed, the server routes by path or to
// the saved default machine, and the start lands on a machine without the
// folder. Any other spawn keeps that routing: a folder in home is on every
// machine, or folder sync fetches it to whichever machine takes it.
export function spawnStartDevice(opts: {
  device?: string;
  worker: boolean;
  cloud: boolean;
  folderHere: boolean;
  folderOutsideHome: boolean;
  thisDevice: string;
}): string | undefined {
  if (opts.device) return opts.device;
  if (opts.cloud || !opts.folderHere) return undefined;
  return opts.worker || opts.folderOutsideHome ? opts.thisDevice : undefined;
}
