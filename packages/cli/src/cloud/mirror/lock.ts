/**
 * What a mirror's two ends share without the engine that writes the files
 * (apply.ts): the lock, and the script that names the files a mirror wrote. The
 * daemon loads this one and not that.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const MIRROR_STAMP_REL = ".codecast/mirror.json";

/**
 * A python3 program, run on a host with a checkout as its one argument, that
 * prints every file the mirror wrote under that checkout which still holds
 * exactly the bytes it wrote, as a path relative to the checkout. Those files
 * are the laptop's (agent instructions, settings), so bringing a session home
 * must not treat them as host edits.
 */
export function mirrorUntouchedInCheckoutScript(): string {
  return [
    "import hashlib,json,os,sys",
    "home=os.path.expanduser('~');rel=os.path.relpath(sys.argv[1],home)",
    `try: files=json.load(open(os.path.join(home,${JSON.stringify(MIRROR_STAMP_REL)}))).get('files',{})`,
    "except Exception: files={}",
    "for k,v in files.items():",
    " if not k.startswith(rel+'/') or not isinstance(v,dict) or v.get('removed'): continue",
    " try: h=hashlib.sha256(open(os.path.join(home,k),'rb').read()).hexdigest()",
    " except OSError: continue",
    " if h==v.get('written'): print(k[len(rel)+1:])",
  ].join("\n");
}

export const MIRROR_LOCK_REL = ".codecast/mirror.lock";

const LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 250;
const LOCK_UNREADABLE_STALE_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Exclusive ~/.codecast/mirror.lock: an O_EXCL pid+token file. A holder whose
 * pid is dead is broken immediately; an unreadable file older than 5s too;
 * otherwise wait up to 60s in 250ms polls, then give up with the holder's pid.
 */
export async function withMirrorLock<T>(home: string, fn: () => Promise<T>, signal?: AbortSignal, waitMs = LOCK_WAIT_MS): Promise<T> {
  const file = path.join(home, MIRROR_LOCK_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let holderPid: number | null = null;
    let stale = false;
    let seen: string | null = null;
    try {
      seen = fs.readFileSync(file, "utf-8");
      const holder = JSON.parse(seen);
      holderPid = Number.isInteger(holder?.pid) && holder.pid > 0 ? holder.pid : null;
      if (holderPid !== null && !pidAlive(holderPid)) stale = true;
    } catch {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > LOCK_UNREADABLE_STALE_MS) stale = true;
      } catch { /* vanished between attempts: retry */ }
    }
    if (stale) {
      // Only the lock that was judged stale may go: another waiter may have
      // broken it and taken it in the meantime, and its fresh lock must stay.
      try {
        if (seen === null || fs.readFileSync(file, "utf-8") === seen) fs.unlinkSync(file);
      } catch { /* raced */ }
      continue;
    }
    if (Date.now() > deadline) throw new Error(`mirror lock ${file} is held${holderPid ? ` by pid ${holderPid}` : ""}`);
    await sleep(LOCK_POLL_MS);
  }
  try {
    return await fn();
  } finally {
    try {
      if (JSON.parse(fs.readFileSync(file, "utf-8")).token === token) fs.unlinkSync(file);
    } catch { /* someone broke it: nothing to release */ }
  }
}
