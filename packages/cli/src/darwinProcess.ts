// The macOS process table read inside this process, without running `ps`.
//
// Everything the daemon spawns competes with its own git scans and with the
// whole agent fleet at default priority. At load 300 on 16 cores (2026-12-22)
// a `ps` the daemon ran took 18 to 29s, while its own thread, which runs at
// interactive priority (threadQos.ts), was on schedule. A new session waited on
// about eight such commands before its conversation was created. These are the
// sysctls `ps` itself calls, so they give the same answer without a child.
//
// Every reader returns undefined when it cannot say (another platform, no FFI,
// a refused call), and the caller runs `ps`.

export interface DarwinProcess {
  pid: number;
  ppid: number;
  uid: number;
  /** As ps prints it: `ttys012`, or `??` for no terminal. */
  tty: string;
  startedAtMs: number;
  /** The executable's name, cut to 16 bytes by the kernel. */
  comm: string;
  /** Dead, and not yet reaped by its parent. Its pid still answers kill 0. */
  zombie: boolean;
}

// struct kinfo_proc (sys/sysctl.h), the same on arm64 and x86_64.
const KINFO_SIZE = 648;
const OFFSET = { start: 0, stat: 36, pid: 40, comm: 243, uid: 420, ppid: 560, tdev: 572 };
const COMM_MAX = 17;
const CTL_KERN = 1, KERN_PROC = 14, KERN_PROC_ALL = 0, KERN_PROC_PID = 1, KERN_PROCARGS2 = 49;
const PTY_MAJOR = 16;
const SZOMB = 5;
const DEFUNCT = "<defunct>";

type Sysctl = (mib: number[], out: Uint8Array | null) => number | null;
let sysctl: Sysctl | null | undefined;
/** Bytes written (or needed, when `out` is null), or null when the kernel refused. */
function loadSysctl(): Sysctl | null {
  if (sysctl !== undefined) return sysctl;
  sysctl = null;
  if (process.platform !== "darwin") return null;
  try {
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("libSystem.B.dylib", { sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 } });
    sysctl = (mib, out) => {
      const name = new Int32Array(mib);
      const len = new BigUint64Array([BigInt(out?.length ?? 0)]);
      return lib.symbols.sysctl(ptr(name), mib.length, out ? ptr(out) : null, ptr(len), null, 0) === 0 ? Number(len[0]) : null;
    };
  } catch {
    // Not under bun: callers fall back to `ps`.
  }
  return sysctl;
}

function ttyName(dev: number): string | undefined {
  if (dev === -1) return "??";
  return dev >>> 24 === PTY_MAJOR ? `ttys${String(dev & 0xffffff).padStart(3, "0")}` : undefined;
}

function parseRows(buf: Uint8Array): DarwinProcess[] | undefined {
  if (buf.length % KINFO_SIZE !== 0) return undefined; // not the layout read here
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const rows: DarwinProcess[] = [];
  for (let at = 0; at < buf.length; at += KINFO_SIZE) {
    const name = buf.subarray(at + OFFSET.comm, at + OFFSET.comm + COMM_MAX);
    const end = name.indexOf(0);
    rows.push({
      pid: view.getInt32(at + OFFSET.pid, true),
      ppid: view.getInt32(at + OFFSET.ppid, true),
      uid: view.getInt32(at + OFFSET.uid, true),
      // A terminal that is not a pty (the console) has no name here; no agent runs on one.
      tty: ttyName(view.getInt32(at + OFFSET.tdev, true)) ?? "??",
      startedAtMs: Number(view.getBigInt64(at + OFFSET.start, true)) * 1000,
      comm: Buffer.from(end === -1 ? name : name.subarray(0, end)).toString("utf8"),
      zombie: buf[at + OFFSET.stat] === SZOMB,
    });
  }
  return rows;
}

/** Every process on the machine. */
export function darwinProcesses(): DarwinProcess[] | undefined {
  const call = loadSysctl();
  const mib = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0];
  const need = call?.(mib, null);
  if (!call || !need) return undefined;
  // Room for processes born between the two calls.
  const buf = new Uint8Array(need + KINFO_SIZE * 256);
  const got = call(mib, buf);
  const rows = got ? parseRows(buf.subarray(0, got)) : undefined;
  // This process is always in a table that was read correctly.
  return rows?.some((r) => r.pid === process.pid) ? rows : undefined;
}

/** One process, or null when no process has that pid. */
export function darwinProcess(pid: number): DarwinProcess | null | undefined {
  const call = loadSysctl();
  if (!call || !Number.isInteger(pid) || pid <= 0) return undefined;
  const buf = new Uint8Array(KINFO_SIZE);
  const got = call([CTL_KERN, KERN_PROC, KERN_PROC_PID, pid], buf);
  if (got === null) return undefined;
  if (got === 0) return null;
  const row = parseRows(buf.subarray(0, got))?.[0];
  return row?.pid === pid ? row : undefined;
}

export interface ExecStrings { args: string[]; env: string[] }

/** KERN_PROCARGS2 layout: int argc, exec path, NUL padding, argc args, then env strings until an empty one. */
export function parseExecStrings(buf: Uint8Array): ExecStrings {
  const args: string[] = [], env: string[] = [];
  if (buf.length < 4) return { args, env };
  const argc = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getInt32(0, true);
  const dec = new TextDecoder();
  let i = 4;
  const next = () => { const start = i; while (i < buf.length && buf[i] !== 0) i++; const s = dec.decode(buf.subarray(start, i)); i++; return s; };
  next(); // exec path
  while (i < buf.length && buf[i] === 0) i++;
  for (let a = 0; a < argc && i < buf.length; a++) args.push(next());
  while (i < buf.length) { const s = next(); if (!s) break; env.push(s); }
  return { args, env };
}

let execBuf: Uint8Array | undefined;
/** What a process was exec'd with. Undefined for another user's process, which the kernel refuses. */
export function darwinExecStrings(pid: number): ExecStrings | undefined {
  const call = loadSysctl();
  if (!call) return undefined;
  execBuf ??= new Uint8Array(1 << 20); // kern.argmax
  const got = call([CTL_KERN, KERN_PROCARGS2, pid], execBuf);
  return got === null ? undefined : parseExecStrings(execBuf.subarray(0, got));
}

// ps prints a control character as \012, so a prompt in an argument cannot
// break its row in two and pass for a row of its own.
const onOneRow = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);

/** What the table prints of a process's arguments: `program` is the first one, `command` all of them on one row. */
export interface ExecArgs { program: string | undefined; command: string }
type ArgsOwner = Pick<DarwinProcess, "pid" | "uid" | "comm" | "startedAtMs">;

/**
 * While a process is this young its arguments are read each time and not kept:
 * a shell becomes the agent it starts under the same pid. An older one that
 * execs a program of the same name goes on showing its earlier arguments.
 */
export const YOUNG_PROCESS_MS = 30_000;

/**
 * Each process's arguments, asked of the kernel once and kept while it lives.
 * The kernel copies them out of the process's own memory, which on a Mac short
 * of memory has to come back from the compressor or the disk first: 3 to 100ms
 * a process at load 600 (2026-12-26), and the caller's thread waits.
 */
export function createExecArgs(read: (pid: number) => { args: string[] } | undefined = darwinExecStrings, now: () => number = Date.now, me: number | undefined = process.geteuid?.()) {
  const kept = new Map<number, { startedAtMs: number; comm: string } & ExecArgs>();
  const same = (k: { startedAtMs: number; comm: string } | undefined, p: ArgsOwner) => k !== undefined && k.startedAtMs === p.startedAtMs && k.comm === p.comm;
  return {
    /** Undefined when they cannot be read. That is not kept: the next call asks again. */
    of(p: ArgsOwner): ExecArgs | undefined {
      const k = kept.get(p.pid);
      if (k && same(k, p)) return k;
      kept.delete(p.pid);
      // The kernel refuses another user's process, so it is not asked.
      const old = now() - p.startedAtMs >= YOUNG_PROCESS_MS;
      const args = me !== 0 && p.uid !== me ? undefined : read(p.pid)?.args;
      if (!args) return undefined;
      const entry = { startedAtMs: p.startedAtMs, comm: p.comm, program: args[0], command: onOneRow(args.join(" ").trim()) };
      if (old) kept.set(p.pid, entry);
      return entry;
    },
    /** Drops what is kept for processes that are gone from `alive`, the whole table. */
    keepOnly(alive: DarwinProcess[]): void {
      const byPid = new Map(alive.map((p) => [p.pid, p]));
      for (const [pid, k] of kept) {
        const p = byPid.get(pid);
        if (!p || !same(k, p)) kept.delete(pid);
      }
    },
    size: () => kept.size,
  };
}
export type ExecArgsStore = ReturnType<typeof createExecArgs>;
/** The daemon's one store, shared by the whole tables and the one-process reads. */
export const execArgs = createExecArgs();

/** The command line as ps prints it: `(comm)` when the arguments cannot be read. */
export function darwinCommand(p: DarwinProcess, store: ExecArgsStore = execArgs): string {
  if (p.zombie) return DEFUNCT;
  return store.of(p)?.command || unreadCommand(p);
}

/** The command line of a process whose arguments were not read. */
export const unreadCommand = (p: Pick<DarwinProcess, "comm" | "zombie">): string => (p.zombie ? DEFUNCT : onOneRow(`(${p.comm})`));

/** The program as ps prints it in `comm`: the name it was exec'd as, path included. */
export function darwinProgram(p: DarwinProcess): string {
  if (p.zombie) return DEFUNCT;
  return execArgs.of(p)?.program ?? p.comm;
}
