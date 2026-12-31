// Where a CI run's steps execute. The rule both executors hold (from Union's runner, ct-102083): a commit's code
// may see its own run's secrets, never the host, another run, or anything left for the next run.
//
// SlotExecutor (Linux CI hosts, run as root): each step is a transient systemd unit inside the run's slice, run as
// the slot's user `<slot_user><n>` (no sudo, home wiped at every run start), in the slot's network namespace (its
// own loopback, the internet through NAT, of the host only the CI Postgres; IPv6 off), with its own /tmp, IPC and
// /dev/shm, the file system read-only outside its home, other users' processes hidden, and an environment file
// only root reads. Every read of a file a run wrote happens as the slot user: a regular file only, size-capped,
// with a timeout. The host layout (users, namespaces, cluster, mirror, pinned git) is provisioned by the pool
// (ct-103162) to the names in ciConfig.ts's DEFAULT_HOST_LAYOUT.
//
// LocalExecutor (`--unsandboxed`): steps run as the person running cast, in a fresh temp HOME with a runner's
// environment and nothing of theirs. No walls: for trying a repo's ci.toml on a laptop and for the macOS lane until
// the pool's macOS slot exists.

import { spawn, spawnSync } from "../proc.js";
import { osUserName } from "../agentEnv.js";
import { mayDelete } from "../workspace/recordHold.js";
import { closeSync, createWriteStream, existsSync, openSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { CiConfig } from "@codecast/shared/contracts/ciConfig";
import type { JobOs } from "@codecast/shared/contracts/ciWorkflow";

export type Sh = { code: number; out: string; err: string };

/**
 * The ephemeral ports of a slot's namespace, where a run's runners share one loopback as one runner has a VM on
 * GitHub: every connect and listen(0) lands above the fixed ports tests take (per-runner bases from 4901, 9222,
 * 41000-42999), so one runner's sockets never sit on a port another runner's test is about to claim.
 */
export const EPHEMERAL_PORT_RANGE = "49152 60999";
/** /proc's `ip_local_port_range` ("49152\t60999\n") as "49152 60999". */
export const portRange = (text: string) => text.trim().split(/\s+/).filter(Boolean).join(" ");

/**
 * How long a setup command may take (a checkout, reading a job's files, the CI Postgres): ci.toml [host]
 * setup_timeout_minutes, 10 by default. Hosts that also run agent sessions get slow under load, and a 2-minute git
 * checkout timed out there and made two of Union's runs infra (Dec 1). A slow host makes a slow run, not a broken one.
 */
let setupTimeoutMs = 10 * 60_000;
export const setupTimeout = () => setupTimeoutMs;
export function setSetupTimeout(config: Pick<CiConfig, "host">): void {
  setupTimeoutMs = Math.round(config.host.setup_timeout_minutes * 60_000);
}

export function sh(cmd: string, args: string[], opts: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Sh {
  const r = spawnSync(cmd, args, { encoding: "utf-8", input: opts.input, cwd: opts.cwd, timeout: opts.timeoutMs ?? setupTimeoutMs, maxBuffer: 64 * 1024 * 1024, env: opts.env ?? process.env });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: ((r.stderr ?? "") + (r.error ? r.error.message : "")).trim() };
}

/** sh without blocking: a run's concurrent runners check out side by side, not one after another. */
export function shAsync(cmd: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Sh> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout!.on("data", (d: Buffer) => { out += d.toString("utf-8"); });
    child.stderr!.on("data", (d: Buffer) => { err += d.toString("utf-8"); });
    const ms = opts.timeoutMs ?? setupTimeoutMs;
    const timer = setTimeout(() => { err += `\ntimed out after ${ms}ms`; child.kill("SIGKILL"); }, ms);
    child.on("error", (e) => { err += e.message; });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out: out.trim(), err: err.trim() }); });
  });
}

/** A command whose stdin reads a file and/or whose stdout writes one (opened by this process, not the command). */
export function shFiles(cmd: string, args: string[], o: { stdin?: string; stdout?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string }): Sh {
  const inFd = o.stdin ? openSync(o.stdin, "r") : "ignore";
  const outFd = o.stdout ? openSync(o.stdout, "w", 0o600) : "pipe";
  try {
    const r = spawnSync(cmd, args, { encoding: "utf-8", stdio: [inFd, outFd, "pipe"], cwd: o.cwd, timeout: o.timeoutMs ?? 10 * 60_000, maxBuffer: 64 * 1024 * 1024, env: o.env ?? process.env });
    return { code: r.status ?? 1, out: (typeof r.stdout === "string" ? r.stdout : "").trim(), err: ((r.stderr ?? "") + (r.error ? r.error.message : "")).trim() };
  } finally {
    if (typeof inFd === "number") closeSync(inFd);
    if (typeof outFd === "number") closeSync(outFd);
  }
}

export type StepSpec = {
  /** Unique within the run: names the step's unit and its env file. */
  key: string;
  script: string;
  shell: "bash" | "sh";
  cwd: string;
  env: Record<string, string>;
  deadline: number;
  onLine: (line: string) => void;
  /** The cores the step may use (AllowedCPUs syntax), when its runner shares the host with others. */
  cpus?: string;
};
export type StepOutcome = { code: number; timedOut: boolean };

export interface Executor {
  readonly os: JobOs;
  readonly sandboxed: boolean;
  readonly slot: number;
  /** The run user's home; checkouts and scratch live under it. */
  readonly home: string;
  readonly user: string;
  /** Root-owned tool directory (<opt>/git, <opt>/bun/<v>, <opt>/node/<major>), or null when the host's own tools serve. */
  readonly opt: string | null;
  /** Every step's environment on top of the runner's own: caches that outlive the run's HOME. */
  readonly cacheEnv?: Record<string, string>;
  /** The PATH every step starts from. */
  basePath(): string;
  /** git as the run user, reading no config of its own. */
  git(args: string[], cwd: string, timeoutMs?: number): Sh;
  /** The same, without blocking the runner (checkouts). */
  gitAsync(args: string[], cwd: string, timeoutMs?: number): Promise<Sh>;
  mkdirs(dirs: string[]): void;
  /** A command as the run user outside any step (a cache's tar): stdin from a file, stdout to one, each opened by the runner. */
  asUser(argv: string[], io?: { stdin?: string; stdout?: string; timeoutMs?: number }): Sh;
  /** A file a step wrote: a regular file only, at most maxBytes, null when absent or anything else. */
  readRunFile(file: string, maxBytes?: number): string | null;
  /** The regular files directly in a directory a step wrote, matching a glob. */
  listRunFiles(dir: string, pattern: string): string[];
  runStep(s: StepSpec): Promise<StepOutcome>;
  /** The bin directory of a pinned bun (installed once per version), or null to use the host's. */
  bunBin(version: string): string;
  nodeBin(major: string): string;
  /**
   * A tool directory as the job's own: a copy owned by the run user under dest, as GitHub's setup actions install
   * into the runner user's home (code that treats a root-owned runtime as an MDM install sees what it would there).
   */
  ownCopy(bin: string, dest: string): string;
  /** A Postgres database of its own for one job runner, as a URL only the run's environment holds. */
  postgres?(port: number, db: string): string;
  /** End every process the run left, drop its Postgres role, remove its work tree. */
  cleanup(workDir: string): void;
}

/** git as root or as a run user reads only this, and no system config: a run cannot plant hooks or aliases for the next. */
const gitEnv = (config: CiConfig) => ({ GIT_CONFIG_GLOBAL: config.host.gitconfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });

// A step's git: its global config is the job's own ~/.gitconfig (empty, as on GitHub), and code that reads
// GIT_CONFIG_GLOBAL as the person's config finds nothing; the root-owned mirror stays trusted through the env.
const stepGitEnv = (config: CiConfig) => ({ GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: config.host.mirror });

/**
 * Checkout-local git config keys that make git run a command. A step can write the checkout's .git/config, and the
 * runner's own git (a later `actions/checkout` ref move) runs outside the step's walls, so a planted fsmonitor, filter
 * driver, alias or include would run there. The runner sets none of these, so finding one refuses the git call.
 */
const COMMAND_CONFIG = /^(core\.(fsmonitor|sshcommand|pager|editor|askpass|hookspath|gitproxy|alternaterefscommand)|filter\..+|diff\..+\.(command|textconv)|merge\..+\.driver|alias\..+|include\.path|includeif\..+|credential\..*|uploadpack\..+|sequence\.editor|gpg\..*program|.+\.helper)$/i;

export function plantedGitConfig(localKeys: string[]): string[] {
  return localKeys.map((k) => k.trim()).filter((k) => k && COMMAND_CONFIG.test(k));
}

/** The runner's git: no hooks and no fsmonitor, whatever the checkout's config says. */
const RUNNER_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/** Runs `git` through `run` after checking the checkout's own config for anything that would execute. */
function guardedGit(run: (argv: string[]) => Sh, args: string[]): Sh {
  // Reading config runs nothing; an absent or unreadable local config lists nothing.
  const listed = run(["git", ...RUNNER_GIT, "config", "--local", "--name-only", "--list"]);
  const planted = listed.code === 0 ? plantedGitConfig(listed.out.split("\n")) : [];
  if (planted.length) return { code: 1, out: "", err: `refused: the checkout's git config sets ${planted.join(", ")}, which a step must have written` };
  return run(["git", ...RUNNER_GIT, ...args]);
}

async function guardedGitAsync(run: (argv: string[]) => Promise<Sh>, args: string[]): Promise<Sh> {
  const listed = await run(["git", ...RUNNER_GIT, "config", "--local", "--name-only", "--list"]);
  const planted = listed.code === 0 ? plantedGitConfig(listed.out.split("\n")) : [];
  if (planted.length) return { code: 1, out: "", err: `refused: the checkout's git config sets ${planted.join(", ")}, which a step must have written` };
  return run(["git", ...RUNNER_GIT, ...args]);
}

/** A value for a systemd EnvironmentFile line: double-quoted, with `\` and `"` escaped (systemd expands nothing). */
const envLine = (k: string, v: string) => `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

function pump(stream: NodeJS.ReadableStream, onLine: (l: string) => void) {
  let buf = "";
  stream.on("data", (d: Buffer) => {
    buf += d.toString("utf-8");
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const p of parts) onLine(p);
  });
  stream.on("end", () => buf && onLine(buf));
}

const RUN_ROLE = /^[a-z_]+\d+_[0-9a-f]{12}_[0-9a-z]+$/;

export class SlotExecutor implements Executor {
  readonly os = "linux" as const;
  readonly sandboxed = true;
  readonly user: string;
  readonly home: string;
  readonly opt: string;
  private stepSeq = 0;
  private pgRole: { role: string; password: string } | null = null;
  constructor(readonly config: CiConfig, readonly slot: number, readonly runId: string, readonly slice: string, private onSecret: (name: string, value: string) => void) {
    this.user = `${config.host.slot_user}${slot}`;
    this.home = `/home/${this.user}`;
    this.opt = config.host.opt;
  }
  private get netns() { return this.user; }
  private get state() { return path.join(this.config.host.state, this.runId); }

  basePath() {
    return `${this.opt}/git/bin:${this.opt}/node/default/bin:/usr/local/bin:/usr/bin:/bin`;
  }

  /** A command as the slot's user, outside any step (the checkout, reading what a step wrote). */
  private slotArgv(args: string[], cwd?: string): string[] {
    const env = ["env", "-i", `HOME=${this.home}`, `PATH=${this.basePath()}`, ...Object.entries(gitEnv(this.config)).map(([k, v]) => `${k}=${v}`)];
    return ["-u", this.user, "--", ...env, ...(cwd ? ["sh", "-c", 'cd "$0" && exec "$@"', cwd] : []), ...args];
  }

  private asSlot(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Sh {
    return sh("runuser", this.slotArgv(args, opts.cwd), { timeoutMs: opts.timeoutMs });
  }

  git(args: string[], cwd: string, timeoutMs?: number) {
    return guardedGit((argv) => this.asSlot(argv, { cwd, timeoutMs }), args);
  }

  gitAsync(args: string[], cwd: string, timeoutMs?: number) {
    return guardedGitAsync((argv) => shAsync("runuser", this.slotArgv(argv, cwd), { timeoutMs }), args);
  }

  mkdirs(dirs: string[]) {
    this.asSlot(["mkdir", "-p", ...dirs]);
  }

  asUser(argv: string[], io: { stdin?: string; stdout?: string; timeoutMs?: number } = {}): Sh {
    return shFiles("runuser", ["-u", this.user, "--", "env", "-i", `HOME=${this.home}`, `PATH=${this.basePath()}`, ...argv], io);
  }

  readRunFile(file: string, maxBytes = 8 * 1024 * 1024): string | null {
    const r = spawnSync("runuser", ["-u", this.user, "--", "sh", "-c", '[ -f "$1" ] && [ ! -L "$1" ] && exec head -c "$2" -- "$1"', "_", file, String(maxBytes)], { encoding: "utf-8", timeout: 30_000, maxBuffer: maxBytes + 1024 });
    return r.status === 0 ? (r.stdout ?? "") : null;
  }

  listRunFiles(dir: string, pattern: string): string[] {
    const r = this.asSlot(["find", dir, "-maxdepth", "1", "-type", "f", "-name", pattern, "-printf", "%f\\n"], { timeoutMs: 30_000 });
    return r.code === 0 ? r.out.split("\n").filter((f) => f && !f.includes("/")) : [];
  }

  /** Every process of the slot's user, ended by pid (the slot's user runs nothing between runs). */
  private endProcesses() {
    for (const p of sh("pgrep", ["-u", this.user]).out.split("\n").filter((x) => /^\d+$/.test(x))) {
      try { process.kill(Number(p), "SIGKILL"); } catch {}
    }
  }

  /**
   * The slot's walls, checked before a run: its namespace, the host rules that let it reach only Postgres, the rule
   * that keeps its user off the host's own network, IPv6 off on both ends, and its ephemeral port range (set here when
   * the host left it at the kernel's). A missing one makes the run infra.
   */
  wallsMissing(): string | null {
    const s = this.slot;
    const iface = `ownci-h${s}`;
    const peer = `ownci-p${s}`;
    if (sh("ip", ["netns", "exec", this.netns, "true"]).code !== 0) return `no network namespace ${this.netns}`;
    const rules: Array<[string, string[]]> = [
      ["iptables", ["-C", "INPUT", "-i", iface, "-j", `OWNCI-IN-${s}`]],
      ["iptables", ["-C", "FORWARD", "-i", iface, "-j", `OWNCI-FWD-${s}`]],
      ["ip6tables", ["-C", "INPUT", "-i", iface, "-j", "REJECT"]],
      ["ip6tables", ["-C", "FORWARD", "-i", iface, "-j", "REJECT"]],
      ["iptables", ["-C", "OUTPUT", "-m", "owner", "--uid-owner", this.user, "-j", "REJECT"]],
      ["ip6tables", ["-C", "OUTPUT", "-m", "owner", "--uid-owner", this.user, "-j", "REJECT"]],
    ];
    if (Object.keys(this.config.services).length) {
      rules.push(["iptables", ["-C", "OUTPUT", "-m", "owner", "--uid-owner", this.config.host.pg_admin, "-j", "OWNCI-PG-OUT"]]);
      rules.push(["ip6tables", ["-C", "OUTPUT", "-m", "owner", "--uid-owner", this.config.host.pg_admin, "-j", "OWNCI-PG-OUT"]]);
    }
    for (const [tool, rule] of rules) if (sh(tool, rule).code !== 0) return `${tool} rule missing: ${rule.join(" ")}`;
    if (sh("cat", [`/proc/sys/net/ipv6/conf/${iface}/disable_ipv6`]).out !== "1") return `IPv6 is on for ${iface}`;
    if (sh("ip", ["netns", "exec", this.netns, "cat", `/proc/sys/net/ipv6/conf/${peer}/disable_ipv6`]).out !== "1") return `IPv6 is on for ${peer}`;
    if (!existsSync(path.join(this.opt, "git", "bin", "git"))) return `no pinned git at ${this.opt}/git`;
    // Set, not only checked: a host built before ci-pool-hosts.sh set the range kept the kernel's 32768, and one
    // runner's connections took the 41xxx ports another runner's test reserves (codecast-ci-2, 2026-12-13).
    const range = () => portRange(sh("ip", ["netns", "exec", this.netns, "cat", "/proc/sys/net/ipv4/ip_local_port_range"]).out);
    if (range() !== EPHEMERAL_PORT_RANGE) sh("ip", ["netns", "exec", this.netns, "sysctl", "-qw", `net.ipv4.ip_local_port_range=${EPHEMERAL_PORT_RANGE}`]);
    if (range() !== EPHEMERAL_PORT_RANGE) return `ephemeral ports in ${this.netns} are ${range() || "unreadable"}, not ${EPHEMERAL_PORT_RANGE}`;
    return null;
  }

  /** The slot user's home, emptied and made anew (700, owned by the user). */
  freshHome() {
    this.endProcesses();
    rmSync(this.home, { recursive: true, force: true });
    mkdirSync(this.home, { mode: 0o700 });
    sh("chown", [`${this.user}:${this.user}`, this.home]);
  }

  private psqlAdmin(sql: string, db = "postgres", port = 5440) {
    return sh("runuser", ["-u", this.config.host.pg_admin, "--", "psql", "-h", this.config.host.pg_socket, "-p", String(port), "-d", db, "-v", "ON_ERROR_STOP=1", "-Atq", "-f", "-"], { input: sql, timeoutMs: 90_000 });
  }

  /** A run's role and everything it holds: its sessions, its databases, what it owns elsewhere, then the role. */
  dropRole(role: string, port: number) {
    if (!RUN_ROLE.test(role)) throw new Error(`not a run role: ${role}`);
    this.psqlAdmin(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${role}'`, "postgres", port);
    const owned = this.psqlAdmin(`SELECT d.datname FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE r.rolname = '${role}'`, "postgres", port);
    for (const db of owned.code === 0 ? owned.out.split("\n").filter(Boolean) : []) this.psqlAdmin(`DROP DATABASE IF EXISTS "${db.replace(/"/g, '""')}" WITH (FORCE)`, "postgres", port);
    for (const db of ["postgres", "template1"]) this.psqlAdmin(`DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN EXECUTE 'DROP OWNED BY ${role}'; END IF; END $$`, db, port);
    const dropped = this.psqlAdmin(`DROP ROLE IF EXISTS ${role}`, "postgres", port);
    if (dropped.code !== 0) throw new Error(`could not drop the run role ${role}: ${dropped.err}`);
  }

  /**
   * A fresh login role for this run in its slot's group (which pg_hba admits only from the slot's namespace):
   * CREATEDB, no superuser, GitHub's 97 connections, a password made now that exists only in this run. The group is
   * reset first, and a group that keeps a setting makes the run infra.
   */
  private runRole(port: number): { role: string; password: string } {
    if (this.pgRole) return this.pgRole;
    const group = `${this.config.host.pg_group}${this.slot}`;
    this.psqlAdmin(`ALTER ROLE ${group} RESET ALL`, "postgres", port);
    const kept = this.psqlAdmin(`SELECT count(*) FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = '${group}'`, "postgres", port);
    if (kept.code !== 0 || kept.out.trim() !== "0") throw new Error(`the slot group ${group} keeps settings after RESET ALL (${kept.out || kept.err})`);
    const role = `${group}_${this.runId.replace("-", "_")}`;
    this.dropRole(role, port);
    const password = randomBytes(24).toString("hex");
    this.onSecret("CASTCI_PG_PASSWORD", password);
    const made = this.psqlAdmin(`CREATE ROLE ${role} LOGIN CREATEDB NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 97 IN ROLE ${group} PASSWORD '${password}'`, "postgres", port);
    if (made.code !== 0) throw new Error(`could not make the run role ${role}: ${made.err.split(password).join("***")}`);
    this.pgRole = { role, password };
    return this.pgRole;
  }

  postgres(port: number, db: string): string {
    if (!/^[a-z0-9_]+$/.test(db)) throw new Error(`not a database name: ${db}`);
    const { role, password } = this.runRole(port);
    const made = this.psqlAdmin(`CREATE DATABASE "${db}" OWNER ${role}`, "postgres", port);
    if (made.code !== 0 && !/already exists/.test(made.err)) throw new Error(`could not make database ${db}: ${made.err}`);
    // 127.0.0.1:<port> inside the slot's namespace is forwarded to the CI cluster.
    return `postgresql://${role}:${password}@127.0.0.1:${port}/${db}?sslmode=disable`;
  }

  bunBin(version: string): string {
    // Only pool provisioning may download tools for the privileged runner.
    if (version !== "1.4.4" && version !== "1.5.0") throw new Error(`unsupported CI bun version: ${version}`);
    const bin = path.join(this.opt, "bun", version, "bin");
    if (!existsSync(path.join(bin, "bun"))) throw new Error(`bun ${version} missing at ${bin}: rerun CI pool setup`);
    return bin;
  }

  nodeBin(major: string): string {
    const bin = path.join(this.opt, "node", major, "bin");
    if (!existsSync(path.join(bin, "node"))) throw new Error(`the host has no node ${major} at ${bin}: the CI pool's image provisions it`);
    return bin;
  }

  ownCopy(bin: string, dest: string): string {
    const r = this.asSlot(["sh", "-c", 'mkdir -p "$1" && cp -a "$2"/. "$1"/', "_", dest, bin]);
    if (r.code !== 0) throw new Error(`could not copy ${bin} for the job: ${r.err}`);
    return dest;
  }

  runStep(s: StepSpec): Promise<StepOutcome> {
    const n = ++this.stepSeq;
    const unit = `ownci-step-${this.runId}-${n}`;
    const envFile = path.join(this.state, `${s.key}-${n}.env`);
    mkdirSync(path.dirname(envFile), { recursive: true, mode: 0o700 });
    writeFileSync(envFile, `${Object.entries({ ...s.env, ...stepGitEnv(this.config) }).map(([k, v]) => envLine(k, v)).join("\n")}\n`, { mode: 0o600 });
    const left = Math.max(5, Math.ceil((s.deadline - Date.now()) / 1000));
    const h = this.config.host;
    // A step's result is its shell's, as on GitHub: what it leaves running is KILLed when the shell exits (KillMode=mixed),
    // where systemd's default TERMs it and, when it ignores TERM (a test's leaked daemon), waits 90s and fails the unit.
    // systemd ignores SIGPIPE in a unit by default; a GitHub step does not, and a pipeline's writer must die with it.
    // A step's /tmp is a tmpfs of its own (GitHub's runners each have a disk; here every runner shares one EBS volume,
    // and the tests' scratch repos in /tmp held its IOPS at the cap, stalling workers on the ext4 journal).
    const args = [
      "--wait", "--pipe", "--collect", "--quiet", `--unit=${unit}`, `--slice=${this.slice}`,
      `--uid=${this.user}`, `--gid=${this.user}`,
      "-p", `NetworkNamespacePath=/run/netns/${this.netns}`,
      "-p", `BindReadOnlyPaths=${h.resolv}:/run/systemd/resolve/stub-resolv.conf`,
      "-p", "TemporaryFileSystem=/tmp:mode=1777,size=12G", "-p", "TemporaryFileSystem=/var/tmp:mode=1777,size=4G", "-p", "PrivateIPC=yes", "-p", "TemporaryFileSystem=/dev/shm:mode=1777", "-p", "TemporaryFileSystem=/run/lock:mode=1777",
      "-p", "ProtectHome=tmpfs", "-p", `BindPaths=${this.home}`,
      "-p", "ProtectSystem=strict", "-p", `ReadWritePaths=${this.home}`,
      "-p", "ProtectProc=invisible", "-p", "NoNewPrivileges=yes", "-p", "IgnoreSIGPIPE=no", "-p", "KillMode=mixed",
      "-p", "InaccessiblePaths=-/run/postgresql", "-p", `InaccessiblePaths=-${h.pg_socket}`, "-p", `InaccessiblePaths=-${path.dirname(h.env_file)}`, "-p", `InaccessiblePaths=-${h.state}`,
      "-p", "InaccessiblePaths=-/run/dbus", "-p", "InaccessiblePaths=-/run/snapd.socket", "-p", "InaccessiblePaths=-/run/snapd-snap.socket",
      "-p", "InaccessiblePaths=-/run/systemd/journal",
      "-p", `EnvironmentFile=${envFile}`, "-p", `WorkingDirectory=${s.cwd}`,
      "-p", `RuntimeMaxSec=${left + 60}`,
      ...(s.cpus ? ["-p", `AllowedCPUs=${s.cpus}`] : []),
      ...(s.shell === "bash" ? ["/bin/bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", s.script] : ["/bin/sh", "-e", "-c", s.script]),
    ];
    return new Promise((resolve) => {
      const child = spawn("systemd-run", args, { stdio: ["ignore", "pipe", "pipe"] });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        sh("systemctl", ["stop", `${unit}.service`]);
      }, left * 1000);
      pump(child.stdout!, s.onLine);
      pump(child.stderr!, s.onLine);
      const done = (code: number) => {
        clearTimeout(timer);
        rmSync(envFile, { force: true });
        resolve({ code: timedOut ? 124 : code, timedOut });
      };
      child.on("close", (code) => done(code ?? 1));
      child.on("error", (err) => { s.onLine(`##[error]${err.message}`); done(127); });
    });
  }

  cleanup(workDir: string) {
    this.endProcesses();
    // A checkout per runner, each with its own node_modules: removed side by side, as one rm took 19s for 23 of them.
    sh("sh", ["-c", 'for d in "$0"/* "$0"/.[!.]*; do [ -e "$d" ] && rm -rf -- "$d" & done; wait', workDir], { timeoutMs: 10 * 60_000 });
    rmSync(workDir, { recursive: true, force: true });
    const pg = Object.values(this.config.services)[0];
    if (this.pgRole && pg) this.dropRole(this.pgRole.role, pg.port);
    rmSync(this.state, { recursive: true, force: true });
  }
}

/** A tool pinned by version under `root/<version>/bin`, installed once (root-owned, readable) and shared by runs. */
function installedTool(root: string, version: string, valid: RegExp, binName: string, install: (tmp: string) => Sh): string {
  if (!valid.test(version)) throw new Error(`not a ${binName} version: ${version.slice(0, 40)}`);
  const dir = path.join(root, version);
  const bin = path.join(dir, "bin");
  const linkBunx = (b: string) => binName === "bun" && sh("ln", ["-sfn", "bun", path.join(b, "bunx")]);
  if (existsSync(path.join(bin, binName))) {
    if (binName === "bun" && !existsSync(path.join(bin, "bunx"))) linkBunx(bin);
    return bin;
  }
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const r = install(tmp);
  if (r.code !== 0 || !existsSync(path.join(tmp, "bin", binName))) throw new Error(`could not install ${binName} ${version}: ${r.err.slice(-300)}`);
  linkBunx(path.join(tmp, "bin"));
  sh("chmod", ["-R", "a+rX", tmp]);
  try { renameSync(tmp, dir); } catch { rmSync(tmp, { recursive: true, force: true }); }
  return bin;
}

/** Longer than any local run lives (the change flow stops Local CI at 30 minutes), so a HOME this old is no live run's. */
export const STALE_HOME_MS = 6 * 60 * 60 * 1000;

const TRASH = /-trash-[0-9a-f]{8}$/;

/**
 * Removes the castci-home-* folders under `dir` that no run needs: a HOME older than `maxAgeMs` (one whose run was
 * killed before dispose() ran and whose reaper died with the host), and a tree already set aside under `-trash-` that no
 * process holds open (its rm died), at once rather than after hours. A live run's HOME never carries `-trash-`, and a
 * tree its rm is still removing is open in that rm, so neither is taken. In the background, as the run starting this
 * sweep would otherwise wait minutes on them. A held machine keeps them all.
 */
export function sweepStaleHomes(dir: string = os.tmpdir(), maxAgeMs = STALE_HOME_MS, now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return removed; }
  const homes = names.filter((n) => n.startsWith("castci-home-")).map((n) => path.join(dir, n)).filter(mayDelete);
  const freshTrash: string[] = [];
  for (const full of homes) {
    try {
      if (now - statSync(full).mtimeMs >= maxAgeMs) removed.push(full);
      else if (TRASH.test(full)) freshTrash.push(full);
    } catch { /* another run took it */ }
  }
  if (freshTrash.length) {
    const open = heldOpen(freshTrash);
    removed.push(...freshTrash.filter((d) => !open.has(d)));
  }
  for (const full of removed) {
    try { removeInBackground(full); } catch { /* not ours to remove */ }
  }
  return removed;
}

/**
 * Which of `dirs` some process has as its working directory or holds a file or folder open inside. Every dir counts as
 * held when that cannot be read, so the sweep falls back to its age rule.
 */
export function heldOpen(dirs: string[]): Set<string> {
  const paths: string[] = [];
  if (process.platform === "linux") {
    let pids: string[] = [];
    try { pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p)); } catch { return new Set(dirs); }
    for (const pid of pids) {
      try { paths.push(readlinkSync(`/proc/${pid}/cwd`)); } catch {}
      let fds: string[] = [];
      try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) { try { paths.push(readlinkSync(`/proc/${pid}/fd/${fd}`)); } catch {} }
    }
  } else {
    const r = sh("lsof", ["-n", "-P", "-w", "-F", "n", "-u", String(process.getuid?.() ?? osUserName())], { timeoutMs: 30_000 });
    if (r.code !== 0 && !r.out) return new Set(dirs);
    for (const l of r.out.split("\n")) if (l.startsWith("n/")) paths.push(l.slice(1));
  }
  // Both sides as the kernel names them: macOS's tmpdir is /var/folders/..., which lsof prints as /private/var/folders/....
  const real = (d: string) => { try { return realpathSync(d); } catch { return d; } };
  return new Set(dirs.filter((d) => { const r = real(d); return paths.some((p) => p === r || p.startsWith(r + "/")); }));
}

/**
 * Starts `argv` where the end of this run cannot stop it. Under `cast run --host` a Linux run lives in a systemd scope
 * that is stopped the moment its command exits, and stopping a scope kills everything in it, a detached process
 * included: each release cut left its 2.3 GB HOME half-removed on offload-2 that way (Dec 22). A transient unit of the
 * user's own systemd manager sits outside the scope. Without one (macOS, no user session) the process is detached,
 * which is enough there since no scope holds it.
 */
export function spawnOutsideRun(argv: string[]): void {
  if (process.platform === "linux") {
    const uid = process.getuid?.();
    const env = { ...process.env, ...(!process.env.XDG_RUNTIME_DIR && uid !== undefined ? { XDG_RUNTIME_DIR: `/run/user/${uid}` } : {}) };
    const r = spawnSync("systemd-run", ["--user", "--collect", "--quiet", "--", ...argv], { stdio: "ignore", env, timeout: 10_000 });
    if (r.status === 0) return;
  }
  spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore" }).unref();
}

/**
 * Moves a tree aside under its own name plus `-trash-<hex>` and removes it in an `rm` outside the run, so nothing waits on
 * it. Removing a release cut's HOME in line on the Mac (its work tree, node_modules, binaries and caches) held the verdict
 * 6m44s and the run's exit 4m08s more (dp-7450). A tree set aside whose rm dies anyway is swept by the next run's start,
 * and a tree already set aside is removed where it is.
 */
export function removeInBackground(dir: string): void {
  let target = dir;
  if (!TRASH.test(dir)) {
    const aside = `${dir}-trash-${randomBytes(4).toString("hex")}`;
    try { renameSync(dir, aside); target = aside; } catch { if (!existsSync(dir)) return; }
  }
  spawnOutsideRun(["rm", "-rf", "--", target]);
}

/**
 * Removes `home` once process `pid` has exited, from outside the run: the HOME of a run killed before dispose() (for
 * memory, at its time limit, cancelled) goes as soon as the run does. dispose() sets the HOME aside first, so a run that
 * ends normally leaves this nothing to do. A held machine keeps what a killed run left.
 */
export function reapWhenGone(pid: number, home: string): void {
  if (!mayDelete(home)) return;
  spawnOutsideRun(["sh", "-c", 'while kill -0 "$1" 2>/dev/null; do sleep 2; done; exec rm -rf -- "$2"', "castci-reap", String(pid), home]);
}

/** A runner's environment on the person's own machine: a temp HOME, no walls. */
export class LocalExecutor implements Executor {
  readonly sandboxed = false;
  readonly slot = 0;
  readonly user = osUserName();
  readonly home: string;
  readonly opt = null;
  readonly os: JobOs;
  /**
   * bun's package cache is the person's own, not one inside the temp HOME: a cut's `bun install` into an empty cache
   * took 21m18s on the Main Mac (dp-7456, 2234 packages). A step here already runs as the person, so sharing it opens nothing.
   */
  readonly cacheEnv = { BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), ".bun", "install", "cache") };
  /** Whether this runner made its temp HOME, and so removes it in dispose(). */
  private readonly ownsHome: boolean;
  constructor(readonly config: CiConfig, root?: string) {
    this.ownsHome = !root;
    if (this.ownsHome) sweepStaleHomes();
    this.home = root ?? mkdtempSync(path.join(os.tmpdir(), "castci-home-"));
    if (this.ownsHome) reapWhenGone(process.pid, this.home);
    this.os = process.platform === "darwin" ? "darwin" : "linux";
  }
  /** Removes the temp HOME this runner made (a few GB of tool caches per run), never one it was handed. */
  dispose() {
    if (this.ownsHome) removeInBackground(this.home);
  }
  basePath() {
    return ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  }
  private gitEnv() { return { HOME: this.home, PATH: this.basePath(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" }; }
  git(args: string[], cwd: string, timeoutMs?: number) {
    return guardedGit(([cmd, ...rest]) => sh(cmd!, rest, { cwd, timeoutMs, env: this.gitEnv() }), args);
  }
  gitAsync(args: string[], cwd: string, timeoutMs?: number) {
    return guardedGitAsync(([cmd, ...rest]) => shAsync(cmd!, rest, { cwd, timeoutMs, env: this.gitEnv() }), args);
  }
  mkdirs(dirs: string[]) {
    for (const d of dirs) mkdirSync(d, { recursive: true });
  }
  asUser(argv: string[], io: { stdin?: string; stdout?: string; timeoutMs?: number } = {}): Sh {
    return shFiles(argv[0]!, argv.slice(1), { ...io, env: { HOME: this.home, PATH: this.basePath() } });
  }
  readRunFile(file: string, maxBytes = 8 * 1024 * 1024): string | null {
    try {
      const st = statSync(file, { throwIfNoEntry: false } as any);
      if (!st || !st.isFile()) return null;
      return readFileSync(file).subarray(0, maxBytes).toString("utf-8");
    } catch {
      return null;
    }
  }
  listRunFiles(dir: string, pattern: string): string[] {
    const re = new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
    try {
      return readdirSync(dir).filter((f) => re.test(f) && statSync(path.join(dir, f)).isFile());
    } catch {
      return [];
    }
  }
  bunBin(version: string): string {
    if (version === Bun.version) return path.dirname(process.execPath.endsWith("/bun") ? process.execPath : sh("which", ["bun"]).out || "/usr/local/bin/bun");
    return installedTool(path.join(os.homedir(), ".cache", "castci", "bun"), version, /^[0-9]+\.[0-9]+\.[0-9]+$/, "bun", (tmp) =>
      sh("bash", ["-c", 'curl -fsSL https://bun.sh/install | BUN_INSTALL="$1" bash -s "bun-v$2" >/dev/null 2>&1', "_", tmp, version], { timeoutMs: 5 * 60_000 }));
  }
  nodeBin(major: string): string {
    const node = sh("node", ["--version"]).out.replace(/^v/, "");
    if (node.split(".")[0] !== major) throw new Error(`this machine has node ${node || "(none)"}, the job pins ${major}`);
    return path.dirname(sh("which", ["node"]).out);
  }
  ownCopy(bin: string): string {
    return bin;
  }
  runStep(s: StepSpec): Promise<StepOutcome> {
    const left = Math.max(5, Math.ceil((s.deadline - Date.now()) / 1000));
    return new Promise((resolve) => {
      const argv = s.shell === "bash" ? ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", s.script] : ["-e", "-c", s.script];
      const child = spawn(s.shell === "bash" ? "/bin/bash" : "/bin/sh", argv, { cwd: s.cwd, env: s.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid!, "SIGKILL"); } catch {}
      }, left * 1000);
      pump(child.stdout!, s.onLine);
      pump(child.stderr!, s.onLine);
      child.on("close", (code) => { clearTimeout(timer); resolve({ code: timedOut ? 124 : (code ?? 1), timedOut }); });
      child.on("error", (err) => { clearTimeout(timer); s.onLine(`##[error]${err.message}`); resolve({ code: 127, timedOut: false }); });
    });
  }
  cleanup(workDir: string) {
    // A work tree inside a HOME this runner made goes with that HOME in dispose().
    if (this.ownsHome && workDir.startsWith(this.home + path.sep)) return;
    removeInBackground(workDir);
  }
}

/** A step's log, each line stamped and workflow commands shown the way a GitHub job log shows them. */
export class JobLog {
  private out: ReturnType<typeof createWriteStream>;
  constructor(readonly file: string, private masker: (t: string) => string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.out = createWriteStream(file, { flags: "a" });
  }
  line(text: string) {
    for (const l of this.masker(text).split(/\r?\n/)) {
      const m = /^::(group|endgroup|error|warning|notice|debug)(?: [^:]*)?::(.*)$/.exec(l);
      this.out.write(`${new Date().toISOString()} ${m ? `##[${m[1]}]${m[2]}` : l}\n`);
    }
  }
  close(): Promise<void> {
    return new Promise((resolve) => this.out.end(resolve));
  }
}
