import * as os from "os";
import * as path from "path";

// One request per line, one reply per line, JSON both ways, over a unix
// socket. A request names a backend method and its arguments; a reply
// carries the result or the error's message. Nothing else is on the wire.

export interface Request {
  id: number;
  method: string;
  params: unknown[];
  /** The write token, on a service that requires one for WRITE_METHODS. */
  auth?: string;
}

/**
 * The methods that act as the person or reach past the archive: sending,
 * tapbacks, and copying a file the service's Full Disk Access can read. A
 * service started with a write token (IMSG_WRITE_TOKEN) answers these only
 * to a client presenting it, so the app that runs the service decides who
 * may send, and every other process on the machine can only read.
 */
export const WRITE_METHODS: ReadonlySet<string> = new Set(["send", "react", "copyAttachment"]);

export type Reply = { id: number; result: unknown } | { id: number; error: string };

/** Where the service listens. `IMSG_SOCKET` moves it (tests, several apps). */
export function defaultSocketPath(): string {
  return process.env.IMSG_SOCKET || path.join(process.env.IMSG_HOME || os.homedir(), ".imsg", "service.sock");
}

/** A scope's name: it becomes a folder, so nothing that could climb out of one. */
export const SCOPE_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * Everything one scope touches on disk: its socket, and the copies of the
 * files it has shown. An agent confined to a scope needs this folder and
 * nothing else of imsg's.
 */
export function scopeDir(scope: string): string {
  if (!SCOPE_NAME.test(scope)) throw new Error(`"${scope}" is not a scope name (lowercase letters, digits, - and _)`);
  return path.join(process.env.IMSG_HOME || os.homedir(), ".imsg", "scopes", scope);
}

/** Where the service answers for one scope: only what that scope shows. */
export function scopeSocketPath(scope: string): string {
  return path.join(scopeDir(scope), "service.sock");
}

export const SERVICE_VERSION = 1;
