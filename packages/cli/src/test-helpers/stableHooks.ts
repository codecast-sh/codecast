// Claude's two session-start hooks, installed into a scratch home by the real
// installer and run at the same time, as Claude Code runs them.

import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { installStableHook } from "../stableContextHooks.js";

export interface StableHookOutputs {
  /** What stable-feed.sh printed, and what stable-feed-rest.sh did. */
  org: string;
  rest: string;
  all: string;
}

export function stableHooks(home: string) {
  const ccDir = path.join(home, ".codecast");
  const bin = path.join(home, "bin");
  const file = (name: string) => path.join(home, ".claude", "hooks", name);
  const saved = process.env.HOME;
  process.env.HOME = home;
  try { installStableHook(); } finally { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; }

  const runOne = async (name: string, payload: object, env: Record<string, string>): Promise<string> => {
    if (!existsSync(file(name))) return "";
    const child = Bun.spawn(["/bin/bash", file(name)], {
      stdin: Buffer.from(JSON.stringify(payload)),
      // No codecast on PATH unless the test put one in home/bin: only the rendered files can answer.
      env: { HOME: home, CODECAST_DIR: ccDir, PATH: "/usr/bin:/bin:/sbin", ...env },
      stdout: "pipe", stderr: "ignore",
    });
    const out = await new Response(child.stdout).text();
    await child.exited;
    return out;
  };

  return {
    ccDir,
    cacheDir: path.join(ccDir, "stable-cache"),
    file,
    /** Put a `codecast` of this script on the hooks' PATH. */
    codecast(script: string) {
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, "codecast"), script);
      chmodSync(path.join(bin, "codecast"), 0o755);
    },
    async run(payload: object = {}, env: Record<string, string> = {}): Promise<StableHookOutputs> {
      const [org, rest] = await Promise.all([runOne("stable-feed.sh", payload, env), runOne("stable-feed-rest.sh", payload, env)]);
      return { org, rest, all: org + rest };
    },
  };
}
