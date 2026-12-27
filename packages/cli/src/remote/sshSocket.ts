import { createHash } from "node:crypto";
import * as path from "node:path";
import { agentTempDir } from "../tempFiles.js";

/** The kernel's limit on a socket path (104 bytes on macOS), less the suffix ssh adds while it binds. */
const MAX_SOCKET_PATH = 104 - 18;

/**
 * The ssh control socket for one kind of connection to one host, in a folder
 * only this user can enter. Whoever opens a control socket rides its signed-in
 * connection. A name too long for a socket is hashed.
 */
export function sshSocketPath(kind: string, host: { user: string; address: string }): string {
  const dir = agentTempDir("ssh");
  const named = path.join(dir, `cast-${kind}-${host.user}-${host.address.replace(/[^\w.]/g, "_")}`);
  if (Buffer.byteLength(named) <= MAX_SOCKET_PATH) return named;
  return path.join(dir, createHash("sha256").update(`${kind}\0${host.user}\0${host.address}`).digest("hex").slice(0, 16));
}

/** The ssh option that names a control socket. ssh splits an option's value at a space, so a path with one is quoted. */
export const sshSocketOption = (socket: string): string => `ControlPath=${/\s/.test(socket) ? `"${socket}"` : socket}`;
