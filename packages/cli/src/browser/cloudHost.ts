/**
 * Cloud hosts that a remote browser can run on, and their on/off lifecycle.
 *
 * ## Why this exists, and why it is AWS rather than the Mac
 *
 * The original remote was a Scaleway Apple silicon Mac mini. It cannot scale to
 * zero: Apple's licensing imposes a 24-hour minimum lease, so a machine cannot
 * be deleted before then and there is no stop/start at all — you rent physical
 * hardware and pay until you delete it. Measured against Scaleway's published
 * price for the M1-M, that is about €75 a month to leave running, or a floor of
 * roughly €2.47 every time you create one. Creating per task is therefore WORSE
 * than leaving it up if a person needs a machine twice in a day.
 *
 * A Linux instance has no such floor. It stops in seconds, and a stopped
 * instance bills only for its disk — around a dollar a month against €75. And
 * nothing about browser automation needs macOS: Chrome on Linux is the same
 * Chrome speaking the same protocol, which was verified end to end by carrying
 * a live GitHub session from this Mac into a Chrome on EC2.
 *
 * So Macs are kept only for work that genuinely needs macOS, and the browser
 * runs on Linux.
 *
 * ## The shape
 *
 * `ensureUp` is the whole interface: given a host, make it reachable, whatever
 * that takes. Booting a stopped instance is an implementation detail the caller
 * should not have to know about — asking to send a session somewhere is the
 * same act whether the machine happens to be awake.
 */

import { execFile, execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { sshControlPath, sshDestination, sshIdentity, type RemoteHost } from "../remote/session-move.js";
import { sshSocketOption } from "../remote/sshSocket.js";
import { codecastPath } from "../codecastDir.js";
import { hostProvider, hostSleeps, isMacHost } from "../hosts/providers/registry.js";
import { HOST_TAILNET_COMMAND, localTailnet, readHostTailnet, tailnetDialAddress, type TailnetRecord } from "../cloud/tailnet.js";
import { deviceDisplayName, isCiReservation, isRecordsReservation, machineCopies, type DeviceNameSource, type MachineCopies, type WakePhase } from "@codecast/shared/contracts";
import { withoutOptInLogins, type HostLogins } from "../remote/agentAuth.js";
import type { HostFacts, HostInspection } from "../hosts/providers/types.js";

export { AwsCliFailed, instanceNameTag } from "../hosts/providers/aws.js";

export type HostState = "running" | "stopped" | "pending" | "missing";

export interface CloudHost {
  /** Stable id: an EC2 instance id, or a Scaleway server uuid. */
  id: string;
  /** codecast: an EC2 machine in codecast's own account (`cast cloud`), woken and stopped through the backend. */
  provider: "aws" | "scaleway-mac" | "codecast" | "namespace";
  region: string;
  profile?: string;
  platform?: "linux" | "darwin";
  /** SSH user for this image. Ubuntu images use `ubuntu`, Scaleway Macs `m1`. */
  user: string;
  keyPath: string;
  proxyCommand?: string;
  maxRunMinutes?: number;
  /** Last known address. Re-read on every boot: a stopped instance loses it. */
  address?: string;
  /** The host's node on the laptop's tailnet, learned over SSH by ensureUp.
   * Dialed instead of `address` only while this laptop sees that node online
   * (cloud/tailnet.ts); absent when the host is not on a tailnet. */
  tailnet?: TailnetRecord;
  /** Stop the machine after this long with nothing using it. 0 disables. */
  idleStopMinutes?: number;
  /** Launched by autoscale (cloud/hostHeadroom): counts against the template's max_extra. */
  autoscaled?: boolean;
  /** The codecast device id of the daemon on the box, learned over SSH the
   * first time a session is placed there (cloud/prepare.ts). Lets the daemon
   * map a wake request (a device id) back to an instance it can boot. */
  deviceId?: string;
  /** The last start the provider refused because the account is blocked; gone once a start works. */
  startRefused?: { at: number; detail: string };
  /** The job this host's daemon is kept for (devices.reserved_for), as last read
   *  from the server by hostReservations. Automatic host picks skip it. */
  reservedFor?: string;
  /** The CI label of a machine that is kept for its records too (reservationsThatCount). */
  alsoForCi?: string;
  /** The server said, in the read that returned this entry (hostReservations), that the machine is open to no team. Never stored: another device can open it at any time. */
  ownerOnly?: true;
  /** Set when `cast hosts create` or `add --provision` registers the host, cleared once `cast hosts provision` finishes with its daemon running. Until then no automatic pick uses or wakes it, even after its device id is learned. */
  setupUnfinished?: boolean;
  /** Set with `setupUnfinished` when `cast hosts create` itself launched the machine (launchedNow), and read only together with it. */
  firstSetup?: boolean;
  /** When the server last said whether this host is reserved. */
  reservationReadAt?: number;
  /** When the server first answered with no device row for this host: nobody has reserved it, which is not the same as never having asked. */
  reservationAskedAt?: number;
  /** The host's git device key (~/.codecast/git/id_ed25519.pub), as last read by the host git setup. */
  gitPubkey?: string;
  /** What the host's key could do against the origin last probed (cloud/hostGit.ts). */
  gitAccess?: HostGitAccessRecord;
  /** What a GitHub App installation token could do against the same repository, over https. */
  gitAppAccess?: HostGitAccessRecord;
  /** When a host with no push access last had its key added to GitHub automatically (cloud/prepare.ts). */
  gitAutoGrantAt?: number;
  /** The human turned the SSH agent bridge on (`cast hosts forward-agent`). Missing = off. */
  forwardAgent?: boolean;
  /** Which of this laptop's logins the daemon, prepare and provision push here (`cast hosts logins`). Missing = every login: hosts registered before the setting. A new host starts with NEW_HOST_LOGINS. */
  logins?: HostLogins;
  /** Laptop folders the human approved for this host (`cast hosts reach`), mounted there at the same path while both are up (cloud/reach.ts). */
  reach?: import("../cloud/reach.js").ReachFolder[];
  /** The idle watchdog version `cast hosts provision` last installed (provisionLinux.ts). */
  watchdogVersion?: number;
  /** Several people share this host, each with their own Linux user, logins
   * and peer daemon (browser/sharedHost.ts). Set by `cast hosts provision --shared`. */
  shared?: boolean;
  /** Refuse cookie carries into this host's browser (a host shared with
   * teammates). Default: allowed. Set by hand in hosts.json today; a CLI
   * switch must write it through patchHost. Read by cloud/browserSync.ts. */
  browserSync?: boolean;
  /** Allow a whole cookie jar carry (`cast browser sync --all` on the host)
   * into this host. Default: refused, because any process on the host can ask
   * for one, and the laptop cannot prove the listener is the managed Chrome.
   * Set by hand in hosts.json. Read by cloud/browserSync.ts. */
  browserSyncAll?: boolean;
  /** Sessions on this host drive the laptop's own Chrome while the laptop is
   *  up (cloud/browserLink.ts). Missing = on; `cast browser extension revoke
   *  --host` sets false, `cast browser extension link --host` sets true. */
  laptopBrowser?: boolean;
  /** Sessions on this host may drive this laptop's apps through `cast
   *  computer --on laptop` (computer/remoteGrant.ts). Missing = off; only the
   *  person grants it, on the laptop (`cast computer remote grant`). */
  laptopComputer?: import("../computer/remoteGrant.js").ComputerHostGrant;
  /** Sessions on this host may read and send the person's iMessage on this
   *  laptop through `cast imsg` (imsg/remote.ts). Missing = off; only the
   *  person grants it, on the laptop (`cast imsg remote grant`). */
  laptopMessages?: import("../computer/remoteGrant.js").ComputerHostGrant;
}

/** A face other than the Chrome the person granted this host: reason to hold its link and keep its key. */
export function hostHasLaptopGrant(cloud: Pick<CloudHost, "laptopComputer" | "laptopMessages">): boolean {
  return !!cloud.laptopComputer || !!cloud.laptopMessages;
}

export interface HostGitAccessRecord {
  origin: string;
  read: boolean;
  write: boolean;
  readonly?: boolean;
  checkedAt: number;
  error?: string;
}

/**
 * The registry entry for a host argument: an instance id, or the default
 * Linux host when none is named. Throws with the registration recipe when
 * nothing matches — a silent "first host" pick would boot the wrong machine.
 */
export function resolveCloudHost(hostArg?: string): CloudHost {
  const hosts = readHosts();
  if (hostArg) {
    const named = hosts.find((h) => h.id === hostArg);
    if (!named) throw new Error(`no cloud host ${hostArg} is registered (cast hosts ls)`);
    return named;
  }
  return defaultHostOf(hosts);
}

/** Whether a session or run that names no host may go to this one: not kept for one job, and its setup finished. */
export const takesUnnamedWork = (h: CloudHost): boolean => !h.reservedFor && !h.setupUnfinished;

/** The default among hosts automatic placement may use: a Linux EC2 host, else the first. */
export function defaultHostOf(hosts: CloudHost[]): CloudHost {
  const open = hosts.filter(takesUnnamedWork);
  const pick = open.find((h) => isEc2Host(h) && h.platform !== "darwin") ?? open[0];
  if (pick) return pick;
  throw new Error(
    hosts.length
      ? `every registered cloud host is reserved for one job or not set up yet (${hosts.map((h) => `${h.id}: ${h.reservedFor ?? "setup not finished"}`).join(", ")}); name one to use it anyway`
      : "no cloud host is registered — cast hosts add <instance-id> --key <pem>, then cast hosts provision",
  );
}

interface ReservationRow {
  device_id: string;
  reserved_for?: string;
  shared_team_ids?: string[];
  cloud_host?: { instance_id: string } | null;
}

/** The user's machines as the server lists them. */
async function deviceRows(): Promise<Array<ReservationRow & DeviceNameSource>> {
  const { convexClient } = await import("../remote/convexClient.js");
  const cc = await convexClient({ timeoutMs: 5000 });
  return cc.client.query(cc.api.devices.listDevices, { api_token: cc.token });
}

/** Device id → its shown name; empty while the server is out of reach. */
export async function deviceNames(rows: typeof deviceRows = deviceRows): Promise<Map<string, string>> {
  return new Map((await rows().catch(() => [])).map((d) => [d.device_id, deviceDisplayName(d)]));
}

/** An entry's reservation as last read, and whether the server has ever answered for it: an entry with neither a label nor a time says nothing either way. */
export function reservationOf(h: CloudHost): Pick<RemoteHost, "reservedFor" | "alsoForCi" | "reservationKnown"> {
  const known = !!(h.reservedFor || h.reservationReadAt || h.reservationAskedAt);
  return { ...(h.reservedFor ? { reservedFor: h.reservedFor } : {}), ...(h.alsoForCi ? { alsoForCi: h.alsoForCi } : {}), ...(known ? { reservationKnown: true } : {}) };
}

/** How long a reservation read from the server still answers for a host while the server is out of reach. */
const RESERVATION_READ_MS = 10 * 60_000;

/** Of one machine's several reservation labels, those that count, in whatever order they come: records, then CI, then any. A CI label beside a records one holds as well (copiesFor). */
export function reservationsThatCount(all: Array<string | undefined>): Pick<CloudHost, "reservedFor" | "alsoForCi"> {
  const labels = all.map((l) => l?.trim()).filter((l): l is string => !!l);
  const records = labels.find((l) => isRecordsReservation({ reserved_for: l })), ci = labels.find((l) => isCiReservation({ reserved_for: l }));
  return { reservedFor: records ?? ci ?? labels[0], alsoForCi: records && ci };
}

/** machineCopies for a machine with these labels. One kept for its records and for CI gets nothing: no renewal, and no home. */
export const copiesFor = (r: Pick<CloudHost, "reservedFor" | "alsoForCi">): MachineCopies =>
  r.alsoForCi ? { signIns: "none", home: false } : machineCopies({ reserved_for: r.reservedFor });

/**
 * These hosts (the registered ones, unless others are given) with their reservations as the server has them now, each
 * recorded on its registry entry when it has one. A device row is a host's when it carries the host's device id or
 * reports its instance, and any reservation among them holds: an entry may never have learned its device id, or keep
 * one the host has since left. `told` is false when nobody can say whether the host is reserved: no device row is
 * its, or the server is out of reach and the last answer is old. `ownerOnly` has no such fallback: only an answer in
 * this read sets it, and only when the device id the entry knows is among the rows, because an instance reported by
 * another device alone does not say who can use the one there now.
 */
export async function hostReservations(rows: () => Promise<ReservationRow[]> = deviceRows, now = Date.now(), hosts = readHosts()): Promise<Array<{ host: CloudHost; told: boolean }>> {
  if (!hosts.length) return [];
  const devices = await rows().catch(() => null);
  // Recorded for a later read with the server out of reach, so a registry that cannot be written now costs that alone:
  // the answer in hand stands, and one wait on a held lock is enough.
  let writable = true;
  const record = (id: string, patch: Partial<CloudHost>) => {
    if (writable) try { patchHost(id, patch); } catch { writable = false; }
  };
  return hosts.map((host) => {
    if (!devices) return { host: { ...host, ownerOnly: undefined }, told: !!host.reservedFor || now - (host.reservationReadAt ?? 0) < RESERVATION_READ_MS };
    const mine = devices.filter((d) => d.device_id === host.deviceId || d.cloud_host?.instance_id === host.id);
    if (!mine.length) {
      // An empty roster is what a signed-out laptop gets, so it is no answer.
      if (!devices.length) return { host: { ...host, ownerOnly: undefined }, told: false };
      const reservationAskedAt = host.reservationAskedAt ?? now;
      if (!host.reservationAskedAt) record(host.id, { reservationAskedAt });
      return { host: { ...host, reservationAskedAt, ownerOnly: undefined }, told: false };
    }
    const { reservedFor, alsoForCi } = reservationsThatCount(mine.map((d) => d.reserved_for));
    const ownerOnly = (mine.some((d) => d.device_id === host.deviceId) && mine.every((d) => d.shared_team_ids?.length === 0)) || undefined;
    if (host.reservedFor !== reservedFor || host.alsoForCi !== alsoForCi || now - (host.reservationReadAt ?? 0) > 60_000) record(host.id, { reservedFor, alsoForCi, reservationReadAt: now });
    return { host: { ...host, reservedFor, alsoForCi, ownerOnly, reservationReadAt: now }, told: true };
  });
}

/**
 * The registered hosts a session may be placed on when none is named: those not known to be reserved for one job
 * (devices.reserved_for), with their setup finished. A host set up a minute ago has no device row yet and is still one of them. A host named by
 * hand skips this.
 */
export async function openCloudHosts(): Promise<CloudHost[]> {
  return (await hostReservations()).map((r) => r.host).filter(takesUnnamedWork);
}

/** Whether cast ever picks this host for a run that names none: Linux, the default a cloud session gets, with an address. A Mac host is used when named. */
export const pickedUnnamed = (h: CloudHost): boolean => !!h.address && !isMacHost(h);

/**
 * The registered hosts cast may send a run to on its own: those the server says are not reserved, with their setup finished. Nobody watches where
 * such a run goes, so a host whose reservation cannot be told takes none.
 */
export async function hostsOpenToRuns(rows?: () => Promise<ReservationRow[]>): Promise<CloudHost[]> {
  return (await hostReservations(rows)).filter((r) => r.told && takesUnnamedWork(r.host)).map((r) => r.host);
}

/**
 * The registered hosts a laptop's credentials travel to (the Claude login, provider keys, the agent-login bundle):
 * all but CI machines (isCiReservation), whose reservation is read from their device rows by hostReservations. A
 * machine kept for its records alone stays in: the copies themselves only renew there (remote/recordsHost.ts).
 */
export function credentialPushHosts(hosts: CloudHost[]): CloudHost[] {
  return hosts.filter((h) => copiesFor(h).signIns !== "none");
}

/**
 * The reachable hosts a laptop's own credentials and home may travel to: every reachable host but a CI machine. The
 * reservations are re-read from the device rows first, so a host reserved "ci:…" is left out from the next push on.
 */
export async function reachableCredentialHosts(also: RemoteHost[] = []): Promise<RemoteHost[]> {
  return reachableRemoteHosts(also, sshReachable, credentialPushHosts((await hostReservations()).map((r) => r.host)));
}

/** resolveCloudHost with no host named, from fresh reservations. */
export async function defaultCloudHost(): Promise<CloudHost> {
  return defaultHostOf((await hostReservations()).map((r) => r.host));
}

/** The registered host whose daemon is this device, if we have learned it. */
export function hostForDevice(deviceId: string): CloudHost | undefined {
  return readHosts().find((h) => h.deviceId === deviceId);
}

function registryPath(): string {
  return codecastPath("browser", "hosts.json");
}

/** Where the host registry lives, for a reader that re-reads it only when it changed. */
export const registryFile = registryPath;

/** The lock every field-level registry write takes (patchHost). Exported for tests. */
export function registryLockPath(): string {
  return `${registryPath()}.lock`;
}

export function readHosts(): CloudHost[] {
  try {
    return JSON.parse(fs.readFileSync(registryPath(), "utf-8")).hosts ?? [];
  } catch {
    return [];
  }
}

export function writeHosts(hosts: CloudHost[]): void {
  const p = registryPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ hosts: hosts.map((h) => ({ ...h, ownerOnly: undefined })) }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

/** What a host registered from now on starts with: cloud and database credentials stay on the laptop until turned on (`cast hosts logins`). */
export const NEW_HOST_LOGINS: HostLogins = { off: ["aws", "kube", "pgpass", "netrc", "git-credentials"] };

/** Add or replace one entry. A host new to the registry gets the narrow login default unless the caller set one. */
export function upsertHost(host: CloudHost): void {
  const all = readHosts();
  const known = all.some((h) => h.id === host.id);
  const hosts = all.filter((h) => h.id !== host.id);
  hosts.push(known || host.logins ? host : { ...host, logins: structuredClone(NEW_HOST_LOGINS) });
  writeHosts(hosts);
}

const LOCK_RETRIES = 50;
const LOCK_RETRY_MS = 20;
const LOCK_STALE_MS = 5_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run `body` holding a `wx` lockfile, for a small read, change and write that must not interleave with another process's. */
export function withHostFileLock<T>(lock: string, body: () => T): T {
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  for (let attempt = 0; fd === undefined; attempt++) {
    try {
      fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue; }
      } catch { continue; /* vanished: retry immediately */ }
      if (attempt >= LOCK_RETRIES) throw new Error(`host registry is locked (${lock}) — retry in a moment`);
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return body();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lock); } catch { /* broken by another waiter */ }
  }
}

/**
 * Change ONLY the named fields of one registry entry, under a lock.
 *
 * Every other writer used to spread an entry it read at entry time, and
 * `ensureUp` reads its entry before a boot wait of up to three minutes plus
 * the ssh wait: a `cast hosts forward-agent --off` typed during that window
 * was silently reverted to on by the address write that followed, and a
 * fresh gitAccess dropped the same way. Re-reading inside a `wx` lockfile
 * and merging only the patch removes the lost-update window rather than
 * narrowing it. Returns the merged entry, or undefined (and writes nothing)
 * when no entry has that id. A patch that depends on the entry is a function of
 * it, asked under the same lock; one that throws writes nothing.
 */
export function patchHost(id: string, change: Partial<CloudHost> | ((entry: CloudHost) => Partial<CloudHost>)): CloudHost | undefined {
  return withHostFileLock(registryLockPath(), () => {
    const hosts = readHosts();
    const i = hosts.findIndex((h) => h.id === id);
    if (i === -1) return undefined;
    const patch = typeof change === "function" ? change(hosts[i]!) : change;
    const merged = { ...hosts[i]!, ...patch } as CloudHost & Record<string, unknown>;
    // An explicit `undefined` in the patch clears the field (gitPubkey when the host lost its key).
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete merged[k];
    hosts[i] = merged;
    writeHosts(hosts);
    return merged;
  });
}

/** An EC2 machine, in the person's account or codecast's: it has a state, sleeps and wakes. */
export function isEc2Host(host: Pick<CloudHost, "provider">): boolean {
  return hostSleeps(host);
}

export function describeInstance(host: CloudHost): any {
  return hostProvider(host).describe(host);
}

/**
 * What the provider says about this machine right now.
 *
 * "missing" means AWS ANSWERED and the instance is not there. An aws CLI that
 * could not run at all propagates as AwsCliFailed instead — collapsing the two
 * made a daemon without `aws` on PATH report a healthy host as terminated,
 * and the resulting HostGone advice ("remove it with hosts rm") would have
 * had the user delete a perfectly good registration.
 */
export function hostState(host: CloudHost): HostFacts {
  return hostProvider(host).state(host);
}

/**
 * Everything `cast hosts ls` needs about one machine, in as few AWS calls as
 * it can be had: state and address and the bill, from a single
 * describe-instances plus one describe-volumes.
 *
 * The call count is the point. Measured from a laptop on a slow route, each
 * AWS call took forty to seventy seconds, so asking three times what could be
 * asked twice is a minute of a person waiting for a listing. `hostState` stays
 * separate and cheap for the hot paths (waking, moving a session) that need
 * the state and nothing else.
 *
 * A volumes call that fails only costs the disk size: the rest of the answer
 * still returns, and the caller prints the size as unknown.
 */
export function inspectHost(host: CloudHost): HostInspection {
  return hostProvider(host).inspect(host);
}

/** The error for a host that runs and never let this machine in, with what its firewall may have to do with it. */
export async function neverAcceptedSsh(host: CloudHost, address: string, rebooted: boolean, notRebooted?: string): Promise<Error> {
  const block = await hostProvider(host).sshBlock?.(host).catch(() => undefined);
  return new Error(`${host.id} is running but never accepted SSH at ${address}${rebooted ? " (even after a reboot)" : ""}${[notRebooted, block].filter(Boolean).map((why) => `; ${why}`).join("")}`);
}

/**
 * How long a host may take to answer SSH. A first boot from a machine image
 * streams its disk in from the snapshot: cloud-init finished at 140s on
 * 2026-09-29. One already running has booted: if it does not answer within a
 * slow handshake or two its OS is gone (AWS "impaired", 2026-10-24), and a
 * caller with a fallback (cloud-first spawns) should not wait 6 minutes for it.
 * Until its setup has finished, "running" may still be that first boot.
 */
export function sshLeashMs(host: Pick<CloudHost, "platform" | "setupUnfinished">, wasRunning: boolean): number {
  if (wasRunning && !host.setupUnfinished) return 90_000;
  return host.platform === "darwin" ? 25 * 60_000 : 6 * 60_000;
}

/**
 * Make a host reachable, starting it if it is asleep.
 *
 * A booted instance gets a NEW public address, so the registry is rewritten
 * every time rather than trusted — a cached address from the last run points at
 * whatever machine has it now, which is the kind of mistake that only shows up
 * as someone else's server answering your SSH.
 */
export async function ensureUp(
  host: CloudHost,
  onProgress: (msg: string) => void = () => {},
  // Where the boot is, for a person watching it (WAKE_PHASES): a session
  // waiting on this host shows each one as it passes.
  onPhase: (phase: WakePhase) => void = () => {},
  // A public key to let in through the provider for each attempt and then
  // add to the host's authorized_keys: how a laptop that did not launch the
  // host gets in the first time (hosts/adopt.ts).
  // runningAt: the address of a host known to be running. The host is left as
  // it is: never started, rebooted, or its firewall opened, to get in.
  opts: { grantKey?: string; runningAt?: string } = {},
): Promise<CloudHost> {
  const provider = hostProvider(host);
  if (!provider.start) return host;

  const { address, wasRunning } = opts.runningAt ? { address: opts.runningAt, wasRunning: true } : await provider.start(host, { onProgress, onPhase });

  // Running is not the same as accepting SSH: sshd comes up seconds later, and
  // a connection attempted in that window fails in a way that reads as a key
  // problem rather than a timing one.
  //
  // The probe gets a LONG leash and opens a ControlMaster. On a lossy mobile
  // network a handshake that normally takes two seconds was measured at 36 —
  // a 20s kill made every probe "fail" while a bare ssh by hand worked, which
  // is indistinguishable from the host being down. Paying the slow handshake
  // once and parking it in a control socket also means the transfer commands
  // that follow reuse the authenticated connection instead of re-rolling the
  // same dice.
  // The tailnet when this laptop sees the host's node online there, else the
  // public address. A tailnet dial that fails once drops to public for the
  // rest of this wait: the tailnet is an optimisation, never the only way in.
  let dial = tailnetDialAddress(host.tailnet) ?? address;
  const socketFor = (a: string) => sshControlPath({ user: host.user, address: a });
  let socket = socketFor(dial);
  // Evict a wedged master first. A master whose link died silently (mobile
  // network flap) still owns the socket, and every client that attaches to
  // it hangs — measured: a fresh ssh took 2.6s while the multiplexed probe
  // timed out at 60s against the same host. Only a master that fails a quick
  // round trip is evicted: `-O exit` ends a HEALTHY master too, and with it
  // every transfer riding it (the daemon's mirror push died with a silent
  // exit 255 each time a spawn woke the same host, 2026-09-29).
  const masterRunning = spawnSync("ssh", ["-o", sshSocketOption(socket), "-O", "check", sshDestination({ ...host, address: dial })], { timeout: 5_000, stdio: "ignore" }).status === 0;
  if (masterRunning) {
    const answered = spawnSync("ssh", ["-o", sshSocketOption(socket), "-o", "ControlMaster=no", "-o", "BatchMode=yes", sshDestination({ ...host, address: dial }), "true"], { timeout: 10_000, stdio: "ignore" }).status === 0;
    if (!answered) spawnSync("ssh", ["-o", sshSocketOption(socket), "-O", "exit", sshDestination({ ...host, address: dial })], { timeout: 5_000, stdio: "ignore" });
  }
  const bootLeash = sshLeashMs(host, false);
  let sshDeadline = Date.now() + sshLeashMs(host, wasRunning);
  let rebooted = false;
  for (;;) {
    try {
      if (opts.grantKey) provider.grantKey?.(host, opts.grantKey);
      execFileSync(
        "ssh",
        [...sshIdentity(host), "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new",
         "-o", `ConnectTimeout=${host.proxyCommand ? 30 : 10}`, "-o", "BatchMode=yes",
         // Keepalives on the MASTER: without them a dead link is never
         // noticed and the socket stays wedged for ControlPersist's lifetime.
         "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
         "-o", "ControlMaster=auto", "-o", sshSocketOption(socket), "-o", "ControlPersist=120",
         sshDestination({ ...host, address: dial }), "true"],
        { timeout: 60_000, stdio: "ignore" },
      );
      break;
    } catch {
      if (dial !== address) {
        onProgress(`tailnet address ${dial} did not answer; using ${address}`);
        tailnetFailedAt.set(dial, Date.now());
        dial = address;
        socket = socketFor(dial);
        continue;
      }
      if (Date.now() > sshDeadline) {
        // A running host whose OS hung (out of memory, a kernel stall) never
        // answers again on its own, and its daemon is dead with it: every
        // later wake would wait here and fail the same way. Restart it once.
        const impaired = !opts.runningAt && !rebooted && provider.reboot ? provider.impaired?.(host) : undefined;
        if (impaired) {
          onProgress(`${host.id} is running but its OS is not responding (instance status impaired); asking to reboot it`);
          const { autoReboot } = await import("../hosts/autoReboot.js");
          const left = await autoReboot(host, provider, impaired.since);
          if (left) throw await neverAcceptedSsh(host, address, false, `its OS is not responding and codecast did not reboot it: ${left}`);
          onProgress(`rebooting ${host.id}`);
          rebooted = true;
          onPhase("booting");
          sshDeadline = Date.now() + bootLeash;
          await new Promise((r) => setTimeout(r, 30_000));
          continue;
        }
        throw await neverAcceptedSsh(host, address, rebooted);
      }
      onProgress("waiting for it to accept connections…");
      onPhase("ssh_wait");
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  // Learn the host's tailnet node over the connection just made, so the next
  // dial can prefer it (or stop preferring it, once the host leaves). A laptop
  // with no tailnet of its own could not use the answer, so it does not ask.
  onPhase("ssh_up");
  if (opts.grantKey) authorizeKey(host, dial, socket, opts.grantKey);
  const tailnet = localTailnet() ? learnHostTailnet(host, dial, socket) : host.tailnet;

  // Only these fields: a field-level patch under the registry lock, so a
  // toggle or a git-access record written during the boot wait survives.
  patchHost(host.id, { address, tailnet });
  return { ...host, address, tailnet };
}

/**
 * The host's own tailnet record, read over the control socket ensureUp just
 * opened. An ssh that fails keeps what was recorded: a hiccup is not proof
 * the host left the tailnet.
 */
function learnHostTailnet(host: CloudHost, dial: string, socket: string): TailnetRecord | undefined {
  const r = spawnSync("ssh", [...sshIdentity(host), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=auto", "-o", sshSocketOption(socket), "-o", "ControlPersist=120",
    sshDestination({ ...host, address: dial }), HOST_TAILNET_COMMAND], { encoding: "utf-8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? readHostTailnet(r.stdout) : host.tailnet;
}

/** Add `publicKey` to the host user's authorized_keys, once, over the open control socket. */
function authorizeKey(host: CloudHost, dial: string, socket: string, publicKey: string): void {
  const line = publicKey.trim();
  const quoted = `'${line.replace(/'/g, `'\\''`)}'`;
  const r = spawnSync("ssh", [...sshIdentity(host), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=auto", "-o", sshSocketOption(socket), "-o", "ControlPersist=120",
    sshDestination({ ...host, address: dial }),
    `mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && (grep -qxF ${quoted} ~/.ssh/authorized_keys || echo ${quoted} >> ~/.ssh/authorized_keys)`],
    { timeout: 20_000, stdio: "ignore" });
  if (r.status !== 0) throw new Error(`${host.id}: could not add this machine's key to authorized_keys`);
}

/** Put a host to sleep. This is what makes idle cost nothing. */
export function stopHost(host: CloudHost): void {
  hostProvider(host).stop(host);
}

/**
 * The hosts answering SSH right now, as RemoteHosts at the address that
 * answered: every registered cloud host with a last-known address (through
 * reachableRemoteHost, so the tailnet then public), plus `also` (the Scaleway
 * Macs, public only). For flows that must NEVER wake a sleeping box: a
 * stopped instance has released its IP, so the probe is both the liveness
 * check and the staleness filter.
 */
export async function reachableRemoteHosts(also: RemoteHost[] = [], reach = sshReachable, registered: CloudHost[] = readHosts()): Promise<RemoteHost[]> {
  const [cloud, extra] = await Promise.all([
    Promise.all(registered.filter((h) => h.address).map((h) => reachableRemoteHost(h, { toRemoteHost, sshReachable: reach }))),
    Promise.all(also.map(async (h) => ((await reach(h)) ? h : null))),
  ]);
  return [...cloud, ...extra].filter((h): h is RemoteHost => h !== null);
}

/**
 * The first address of a host that answers SSH: its tailnet IP when the
 * laptop sees the node online there, then its public address. A tailnet that
 * claims the node but does not carry the connection costs one probe, never
 * the connection.
 */
export async function reachableRemoteHost(
  host: CloudHost,
  deps: { toRemoteHost: (h: CloudHost) => RemoteHost; sshReachable: (h: RemoteHost) => Promise<boolean> },
  now = Date.now(),
): Promise<RemoteHost | null> {
  const first = deps.toRemoteHost(host);
  if (host.proxyCommand) return (await proxyHostUp(host, first, deps.sshReachable, now)) ? first : null;
  if (await deps.sshReachable(first)) return first;
  if (!host.address || first.address === host.address) return null;
  const pub = deps.toRemoteHost({ ...host, tailnet: undefined });
  return (await deps.sshReachable(pub)) ? pub : null;
}

const muxCheckArgs = (host: RemoteHost): string[] => ["-o", sshSocketOption(sshControlPath(host)), "-O", "check", sshDestination(host)];

const MASTER_LOST_HOLD_OFF_MS = 90_000;
const NSC_RUNNING_TTL_MS = 10_000;
const NSC_NOT_RUNNING_TTL_MS = 30_000;

const masterSeen = new Map<string, { alive: boolean; lostAt?: number }>();
const proxyStateAt = new Map<string, { at: number; up: boolean }>();
const proxyReads = new Map<string, Promise<boolean>>();

function noteMaster(hostId: string, alive: boolean, now: number): void {
  if (alive) masterSeen.set(hostId, { alive: true });
  else if (masterSeen.get(hostId)?.alive) {
    masterSeen.set(hostId, { alive: false, lostAt: now });
    proxyStateAt.delete(hostId);
  }
}

function masterLostLately(hostId: string, now: number): boolean {
  const seen = masterSeen.get(hostId);
  return !!seen && !seen.alive && seen.lostAt !== undefined && now - seen.lostAt < MASTER_LOST_HOLD_OFF_MS;
}

function cachedProxyRunning(hostId: string, now: number): boolean | undefined {
  const seen = proxyStateAt.get(hostId);
  return seen && now - seen.at < (seen.up ? NSC_RUNNING_TTL_MS : NSC_NOT_RUNNING_TTL_MS) ? seen.up : undefined;
}

function readProxyRunning(host: CloudHost, now: number): Promise<boolean> {
  const pending = proxyReads.get(host.id);
  if (pending) return pending;
  const read = (async () => {
    try { return !!(await hostProvider(host).describeAsync?.(host)); } catch { return false; }
  })()
    .then((up) => { proxyStateAt.set(host.id, { at: now, up }); return up; })
    .finally(() => { proxyReads.delete(host.id); });
  proxyReads.set(host.id, read);
  return read;
}

async function controlMasterAlive(host: CloudHost, remote: RemoteHost, reach: (h: RemoteHost) => Promise<boolean>, now = Date.now()): Promise<boolean> {
  const alive = await reach(remote);
  noteMaster(host.id, alive, now);
  return alive;
}

async function proxyHostUp(host: CloudHost, remote: RemoteHost, reach: (h: RemoteHost) => Promise<boolean>, now: number): Promise<boolean> {
  if (await controlMasterAlive(host, remote, reach, now)) return true;
  if (masterLostLately(host.id, now)) return false;
  return cachedProxyRunning(host.id, now) ?? (await readProxyRunning(host, now));
}

export function dialsWithoutWaking(host: CloudHost, now = Date.now()): boolean {
  if (!host.proxyCommand) return true;
  const alive = spawnSync("ssh", muxCheckArgs(toRemoteHost(host)), { timeout: 5_000, stdio: "ignore", env: process.env }).status === 0;
  noteMaster(host.id, alive, now);
  if (alive) return true;
  if (masterLostLately(host.id, now)) return false;
  const cached = cachedProxyRunning(host.id, now);
  if (cached === undefined) void readProxyRunning(host, now);
  return cached ?? false;
}

export async function dialsWithoutWakingNow(host: CloudHost, now = Date.now()): Promise<boolean> {
  return !host.proxyCommand || proxyHostUp(host, toRemoteHost(host), sshReachable, now);
}

export async function connectedRemoteHost(host: CloudHost, reach = sshReachable): Promise<RemoteHost | null> {
  if (!host.proxyCommand) return probedRemoteHost(host, reach);
  const remote = toRemoteHost(host);
  return (await controlMasterAlive(host, remote, reach)) ? remote : null;
}

/** Does anything answer SSH there right now? Cheap, no AWS API call. */
export function sshReachable(host: RemoteHost, timeoutMs = 4000): Promise<boolean> {
  if (host.proxyCommand) {
    return new Promise((resolve) => {
      execFile("ssh", muxCheckArgs(host), { timeout: timeoutMs, env: process.env }, (err) => resolve(!err));
    });
  }
  return new Promise((resolve) => {
    const sock = net.connect({ host: host.address, port: 22 });
    const done = (up: boolean) => { sock.destroy(); resolve(up); };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.setTimeout(timeoutMs, () => done(false));
  });
}

/**
 * The RemoteHost shape the SSH helpers already speak, at the address to dial:
 * the host's tailnet IP while this laptop sees its node online there
 * (cloud/tailnet.ts), else its public address.
 */
/** Whether an opt-in login may go to this host now: its owner's alone by the read it came from (an entry straight from the registry takes none), and not one that only gets renewals (recordsHost.ts copiesTo). */
export const takesOptInLogins = (host: CloudHost): boolean =>
  !!host.ownerOnly && !host.shared && copiesFor(host).signIns === "all";

/** The host's login setting as a push may use it now. */
const loginsTo = (host: CloudHost): HostLogins | undefined => (takesOptInLogins(host) ? host.logins : withoutOptInLogins(host.logins));

export function toRemoteHost(host: CloudHost): RemoteHost {
  if (!host.address) throw new Error(`host ${host.id} has no address — start it first`);
  const home = isMacHost(host) ? `/Users/${host.user}` : `/home/${host.user}`;
  const logins = loginsTo(host);
  return {
    address: tailnetDialAddress(host.tailnet) ?? host.address,
    user: host.user,
    keyPath: host.keyPath,
    remoteBaseDir: `${home}/work`,
    homeDir: home,
    ...(host.proxyCommand ? { proxyCommand: host.proxyCommand } : {}),
    ...(logins ? { logins } : {}),
    ...reservationOf(host),
    fromRegistry: true,
  };
}

const TAILNET_SHUN_MS = 5 * 60_000;
const tailnetFailedAt = new Map<string, number>();

/**
 * toRemoteHost for a caller that dials again and again (a 3 s live-sync tick)
 * and cannot afford a probe each time: a tailnet address that failed lately
 * gives way to the public address until TAILNET_SHUN_MS has passed.
 */
export function dialRemoteHost(host: CloudHost, now = Date.now()): RemoteHost {
  const first = toRemoteHost(host);
  const failed = tailnetFailedAt.get(first.address);
  return failed !== undefined && now - failed < TAILNET_SHUN_MS ? toRemoteHost({ ...host, tailnet: undefined }) : first;
}

/** A dial through dialRemoteHost failed: when it went over the tailnet, use public for a while. True when the next dial moves. */
export function noteDialFailure(host: CloudHost, now = Date.now()): boolean {
  const dialed = dialRemoteHost(host, now).address;
  if (!host.address || dialed === host.address) return false;
  tailnetFailedAt.set(dialed, now);
  return true;
}

const SSH_CONNECT_FAILURE = /ssh: connect to host|Connection timed out|Operation timed out|No route to host|Network is unreachable/i;

/** An error from a dial through dialRemoteHost: when ssh never reached the host over the tailnet, shun it. True when a retry would dial elsewhere. */
export function noteDialError(host: CloudHost | null | undefined, err: unknown, now = Date.now()): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return !!host?.address && SSH_CONNECT_FAILURE.test(msg) && noteDialFailure(host, now);
}

/** The address that answers ssh now (tailnet, then public), for a one-shot command; the usual address when neither answers. */
export async function probedRemoteHost(host: CloudHost, reach = sshReachable): Promise<RemoteHost> {
  return (await reachableRemoteHost(host, { toRemoteHost, sshReachable: reach })) ?? toRemoteHost(host);
}

export function resetDialFailuresForTests(): void {
  tailnetFailedAt.clear();
  proxyStateAt.clear();
  proxyReads.clear();
  masterSeen.clear();
}
