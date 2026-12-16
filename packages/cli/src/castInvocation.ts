/**
 * How to invoke this CLI's own entrypoint as a child process.
 *
 * Three ways the running process can have been started, and each needs a
 * different argv:
 *   - from source  (`bun .../daemon.ts`, `bun .../main.ts`) -> bun + main.<ext>
 *   - compiled bin (`cast _daemon`, `cast computer …`)      -> the cast binary
 *   - off PATH     (anything else)                          -> `cast`
 *
 * Returned as argv parts so callers spawn without shell-quoting hazards; the
 * disclaim prefix joins them itself.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { entryArgv } from "./bunIsolation.js";

/**
 * The entry that sits beside THIS module, which is where it actually is:
 * `src/castInvocation.ts` -> `src/main.ts`, and in a bundled build
 * `dist/daemon.js` -> `dist/main.js`.
 *
 * Why not `dirname(process.argv[1])`, which is what this used to be: argv[1]
 * is only the CLI entry when the CLI entry is what was run. Under `bun test`
 * it is the test file and under `bun scripts/x.ts` it is the script, so the
 * child was handed `<test dir>/main.ts` — a path that never exists. The spawn
 * was detached with its stdio ignored, so the ENOENT was invisible and the
 * only symptom was a helper that never answered (ct-49674).
 */
function entryBesideThisModule(ext: string): string | null {
  const candidate = path.join(import.meta.dir, `main${ext}`);
  return fs.existsSync(candidate) ? candidate : null;
}

export function isCompiledEntry(argv1: string): boolean {
  return argv1.startsWith("/$bunfs/") || argv1.includes("~BUN/");
}

/** Whether `runtime` (argv[0]) is bun, whose `.env` autoload needs turning off; node, the npm dist's runtime, has none. */
export function isBunRuntime(runtime: string): boolean {
  return /^bun(-debug)?(\.exe)?$/i.test(path.basename(runtime));
}

/** The flag that keeps a bun child from loading its cwd's `.env`, for a spawn that runs a cast entry under `runtime`; none under node. */
export function noEnvFileArgs(runtime: string = process.execPath): string[] {
  return isBunRuntime(runtime) ? ["--no-env-file"] : [];
}

export function resolveCastInvocation(argv: readonly string[] = process.argv, execPath = process.execPath): { cmd: string; prefixArgs: string[] } {
  const argv1 = argv[1] || "";
  if (isCompiledEntry(argv1)) return { cmd: fs.existsSync(execPath) ? execPath : "cast", prefixArgs: [] };
  if (argv1.endsWith(".ts") || argv1.endsWith(".js")) {
    const ext = argv1.endsWith(".ts") ? ".ts" : ".js";
    // The argv-derived path stays as the fallback: it is right whenever argv[1]
    // IS the entry, and a wrong guess now fails loudly at the spawn rather than
    // silently.
    const entry = entryBesideThisModule(ext) ?? path.join(path.dirname(argv1), `main${ext}`);
    // Bun loads `.env` and `bunfig.toml` from the working directory unless told not to, and a self-spawn runs in a
    // checkout whose `.env` is that product's, not cast's: a stale GITHUB_TOKEN there outranked gh's own login in
    // every deploy step (dp-5500, dp-5502), and its bunfig preload ran as the user (ct-95521). entryArgv passes
    // --no-env-file and --cwd under bun; node never loads either, and exits 9 on `--no-env-file` (the npm dist runs on node).
    const [cmd, ...prefixArgs] = entryArgv(argv[0]!, entry);
    return { cmd: cmd!, prefixArgs };
  }
  if (!argv1.includes("/")) return { cmd: execPath, prefixArgs: [] };
  return { cmd: "cast", prefixArgs: [] };
}
