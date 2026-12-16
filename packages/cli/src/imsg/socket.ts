/**
 * Where codecast's Messages service listens, and the check that whoever answers
 * there is codecast's own imsg.
 *
 * ~/.imsg/service.sock is imsg's shared default, and other apps bundle imsg
 * too (Averil serves its own copy there, with no write-token check). So
 * codecast's helper serves on a socket of its own under the CLI state
 * directory, and every codecast client talks only to that one. A process can
 * still sit on that path, so a client checks the peer before it sends a
 * request: the pid at the other end of the socket must be running code signed
 * as codecast's imsg (IMSG_REQUIREMENT, the requirement the download and the
 * helper check). The probe is its own connection, made just before the real
 * one; a peer swapped in between is a same-user process racing the client,
 * which could equally read the write token.
 *
 * The check runs codesign and ps, which take up to a second, and the daemon's
 * imsg watch calls it, so both run as async children: the daemon's loop never
 * waits on them.
 */

import { execFileAsync } from "../proc.js";
import { connectMessages, ServiceUnavailable, type ServiceClient } from "@platform/imsg/service";
import { codecastPath } from "../codecastDir.js";
import { IMSG_REQUIREMENT } from "./pin.js";

/** codecast's Messages socket. `CODECAST_IMSG_SOCKET` moves it (tests); the helper reads the same variable. */
export const messagesSocketPath = (): string => process.env.CODECAST_IMSG_SOCKET || codecastPath("imsg", "service.sock");

/** The env var the CLI hands the helper so both sides name the same socket. */
export const MESSAGES_SOCKET_ENV = "CODECAST_IMSG_SOCKET";

/** Null when the process at `pid` may serve codecast's Messages, else why not. */
export type PeerVerifier = (pid: number) => Promise<string | null> | string | null;

/** A peer that is not codecast's imsg: the message names what is there. */
export class PeerRefused extends Error {}

/** What runs as `pid`, for an error a person can act on. */
async function describePid(pid: number): Promise<string> {
  const comm = await execFileAsync("/bin/ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 })
    .then((r) => String(r.stdout).trim())
    .catch(() => "");
  return comm ? `${comm} (pid ${pid})` : `pid ${pid}`;
}

/** codesign's check of a running process against codecast's imsg requirement. */
export async function imsgPeerProblem(pid: number, requirement = IMSG_REQUIREMENT): Promise<string | null> {
  const ok = await execFileAsync("/usr/bin/codesign", ["--verify", `-R=${requirement}`, String(pid)], { encoding: "utf8", timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  if (ok) return null;
  return `${await describePid(pid)} answers codecast's Messages socket but is not codecast's signed imsg`;
}

type PeerLookup = { pid: number } | { absent: true } | { error: string };

let libc: { connect: (fd: number, addr: unknown, len: number) => number; socket: (d: number, t: number, p: number) => number; getsockopt: (fd: number, level: number, name: number, val: unknown, len: unknown) => number; close: (fd: number) => number } | null = null;

/**
 * The pid serving a Unix socket on macOS: connect, then LOCAL_PEERPID. `absent`
 * when nothing listens (the caller's own connect reports that the usual way).
 */
export function socketPeerPid(socketPath: string): PeerLookup {
  if (process.platform !== "darwin") return { error: "the peer check runs on macOS only" };
  const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  libc ??= dlopen("/usr/lib/libSystem.B.dylib", {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    connect: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  }).symbols as unknown as typeof libc;
  const c = libc!;
  const path = new TextEncoder().encode(socketPath);
  // sockaddr_un: sun_len, sun_family (AF_UNIX = 1), sun_path[104] NUL-terminated.
  if (path.length > 103) return { error: `the socket path is too long for a Unix socket: ${socketPath}` };
  const addr = new Uint8Array(106);
  addr[0] = 2 + path.length + 1;
  addr[1] = 1;
  addr.set(path, 2);
  const fd = c.socket(1, 1, 0);
  if (fd < 0) return { error: "could not open a socket to check the Messages service" };
  try {
    if (c.connect(fd, ptr(addr), addr[0]!) !== 0) return { absent: true };
    const pid = new Int32Array(1);
    const len = new Uint32Array([4]);
    // SOL_LOCAL = 0, LOCAL_PEERPID = 2.
    if (c.getsockopt(fd, 0, 2, ptr(pid), ptr(len)) !== 0 || pid[0]! <= 0) return { error: "could not tell which process answers the Messages socket" };
    return { pid: pid[0]! };
  } finally {
    c.close(fd);
  }
}

export interface OurMessagesOptions {
  socketPath?: string;
  verifyPeer?: PeerVerifier;
  /** Finds the peer's pid (tests replace it off macOS). */
  peerPid?: (socketPath: string) => PeerLookup;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  writeToken?: string;
}

/**
 * A client of codecast's own Messages service. Throws ServiceUnavailable when
 * nothing listens, and PeerRefused, naming the process, when something other
 * than codecast's signed imsg does. Nothing is sent to a refused peer.
 */
export async function connectOurMessages(o: OurMessagesOptions = {}): Promise<ServiceClient> {
  const socketPath = o.socketPath ?? messagesSocketPath();
  const peer = (o.peerPid ?? socketPeerPid)(socketPath);
  if ("absent" in peer) throw new ServiceUnavailable(`No Messages service on ${socketPath}`);
  if ("error" in peer) throw new PeerRefused(`codecast will not use the Messages service on ${socketPath}: ${peer.error}`);
  const problem = await (o.verifyPeer ?? imsgPeerProblem)(peer.pid);
  if (problem) throw new PeerRefused(`codecast will not use the Messages service on ${socketPath}: ${problem}`);
  return connectMessages(socketPath, { timeoutMs: o.timeoutMs, requestTimeoutMs: o.requestTimeoutMs, ...(o.writeToken ? { writeToken: o.writeToken } : {}) });
}
