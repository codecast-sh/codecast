// The node a tsc watcher runs on. tsc's bin is `#!/usr/bin/env node`, and a watcher inherits the PATH of whatever
// asked: a daemon or flow runner launched with a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin) finds no node even on a
// Mac that has one under Homebrew or a version manager, and every watcher dies at once with
// "env: node: No such file or directory" (a Ship run's Check on Alexander's MacBook, 2026-12-21).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Where node is commonly installed when a bare PATH lacks it, in the order they are tried. */
export function nodeDirs(home = os.homedir(), readdir: (dir: string) => string[] = safeReaddir): string[] {
  // nvm keeps one folder per version: the newest first.
  const nvm = path.join(home, ".nvm/versions/node");
  const versions = readdir(nvm)
    .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => compareVersions(b, a))
    .map((v) => path.join(nvm, v, "bin"));
  return ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".volta/bin"), ...versions, path.join(home, ".local/share/fnm/aliases/default/bin"), path.join(home, ".asdf/shims"), path.join(home, ".local/share/mise/shims")];
}

/**
 * The PATH for tsc: unchanged when a folder on it holds node, else with the first common install folder that does
 * appended. `found` is false when no node is anywhere it looked.
 */
export function pathWithNode(pathEnv: string | undefined, opts: { home?: string; isFile?: (p: string) => boolean; readdir?: (dir: string) => string[] } = {}): { path: string; found: boolean } {
  const isFile = opts.isFile ?? isExecutable;
  const current = (pathEnv ?? "").split(path.delimiter).filter(Boolean);
  if (current.some((dir) => isFile(path.join(dir, "node")))) return { path: current.join(path.delimiter), found: true };
  const extra = nodeDirs(opts.home, opts.readdir).find((dir) => isFile(path.join(dir, "node")));
  return extra ? { path: [...current, extra].join(path.delimiter), found: true } : { path: current.join(path.delimiter), found: false };
}

/** The last line a watcher logs when tsc found no node, which an asker reads as the reason (deathKind: "no-node"). */
export const NO_NODE_LINE = `tsc did not start: no node to run it, on PATH or in ${nodeDirs("~", () => []).filter((d) => !d.includes(".nvm")).join(", ")} or ~/.nvm. Install Node (\`brew install node\`), then ask again`;

/** Whether tsc's own last words say `env` found no node. */
export const isNoNode = (lines: string[]): boolean => lines.some((l) => /env: ['‘]?node['’]?: No such file or directory/.test(l));

function compareVersions(a: string, b: string): number {
  const pa = a.slice(1).split(".").map(Number);
  const pb = b.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
