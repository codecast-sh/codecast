// The one answer to "where does codecast keep its state on this machine?"
//
// Every restatement of this expression was a chance for two code paths to
// disagree, and they did: readAuthConfig built `$HOME + "/.codecast"` while
// browser/autoShot read CODECAST_DIR first, so under the CODECAST_DIR
// isolation the tests use, the auth reader and the browser settings read
// different directories (ct-49869).
//
// Both halves of the order are load-bearing:
//  - CODECAST_DIR wins, because that variable is how a test, a worktree or a
//    second machine identity moves the whole state tree somewhere else. A
//    reader that ignores it silently escapes the isolation around it.
//  - $HOME is preferred over os.homedir(), because bun caches os.homedir() at
//    startup and does not see later writes to the variable, which is what
//    breaks $HOME-sandboxed tests. os.homedir() remains the fallback for the
//    rare process started with no HOME at all.
//
// Deliberately a leaf: two node builtins, nothing first-party. The
// stable-context fast path reaches it through config/readAuthConfig.js on
// every agent spawn, and that graph must stay small.

import * as os from "node:os";
import * as path from "node:path";

export function defaultConfigDir(): string {
  return process.env.CODECAST_DIR || homeConfigDir();
}

/** The state directory a home folder holds, whatever CODECAST_DIR says: where another account's or the service's daemon keeps its own. */
export function homeConfigDir(home: string = process.env.HOME || os.homedir()): string {
  return path.join(home, ".codecast");
}

/**
 * Shell (bash or sh): the one line by which a hook finds codecast's state
 * directory, in the order defaultConfigDir above uses. Every hook script carries
 * it once, near the top, and every path under the directory is built from
 * $CC_DIR, so a session started under another CODECAST_DIR (a test, a
 * worktree, a second identity) posts to and writes state for that daemon.
 */
export const HOOK_STATE_DIR = `CC_DIR="\${CODECAST_DIR:-$HOME/.codecast}"`;
