/**
 * Register on this machine a cloud host another of the person's machines
 * launched. The host registry and the launch key live only on the machine that
 * ran `cast hosts create` (or autoscale), so without this a move to or from
 * the host, run anywhere else, had no way in.
 *
 * The facts come from the host's device row (cloud_host: instance id, region,
 * provider, reported by the managing machine). Access comes from this
 * machine's own cloud key, let in once through the provider (EC2 Instance
 * Connect, under the same AWS account) and then written to authorized_keys,
 * so later connections need nothing special.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureUp, readHosts, toRemoteHost, upsertHost, type CloudHost, type HostState } from "../browser/cloudHost.js";
import { ensureManagedKey, managedKeyPath } from "../cloud/env/managedHost.js";
import { codecastPath } from "../codecastDir.js";
import { deviceId as thisDeviceId } from "../remote/device.js";
import { sshDestination, sshIdentity } from "../remote/session-move.js";
import { AwsCliFailed, awsDescribe, ec2Inspection } from "./providers/aws.js";
import { sshOpenToAll } from "./providers/ec2Start.js";
import { hostProvider } from "./providers/registry.js";

export interface HostDeviceRow {
  device_id: string;
  label?: string;
  platform?: string;
  reserved_for?: string;
  cloud_host?: { managed_by: string; instance_id: string; provider: CloudHost["provider"]; region?: string; state?: string } | null;
}

export interface AdoptDeps {
  devices: () => Promise<HostDeviceRow[]>;
  key: () => { path: string; pub: string };
  up: typeof ensureUp;
  upsert: (h: CloudHost) => void;
}

async function serverDevices(): Promise<HostDeviceRow[]> {
  const { convexClient } = await import("../remote/convexClient.js");
  const cc = await convexClient({ timeoutMs: 10_000 });
  return cc.client.query(cc.api.devices.listDevices, { api_token: cc.token });
}

const defaultDeps: AdoptDeps = {
  devices: serverDevices,
  key: () => ({ path: managedKeyPath(), pub: ensureManagedKey() }),
  up: ensureUp,
  upsert: upsertHost,
};

/** The host behind `deviceId`, registered here and awake, or an error saying why it cannot be. */
export async function adoptHostForDevice(deviceId: string, log: (line: string) => void, deps: AdoptDeps = defaultDeps): Promise<CloudHost> {
  const devices = await deps.devices();
  const row = devices.find((d) => d.device_id === deviceId);
  const report = row?.cloud_host;
  const name = row?.label ?? deviceId.slice(0, 8);
  if (!report) throw new Error(`${name} has not reported which cloud machine it is (its managing machine reports that while it is online)`);
  const existing = readHosts().find((h) => h.id === report.instance_id);
  if (existing) return existing;
  const manager = devices.find((d) => d.device_id === report.managed_by)?.label ?? report.managed_by.slice(0, 8);
  const host: CloudHost = {
    id: report.instance_id, provider: report.provider, region: report.region ?? "us-west-2",
    platform: "linux", user: "ubuntu", keyPath: "", deviceId,
  };
  if (!hostProvider(host).grantKey) {
    throw new Error(`${name} is a ${report.provider} machine; only ${manager}, which launched it, holds its key`);
  }
  const key = deps.key();
  host.keyPath = key.path;
  log(`  ${host.id}: launched by ${manager}; letting this machine's key in`);
  const up = await deps.up(host, (m) => log(`  ${host.id}: ${m}`), () => {}, { grantKey: key.pub });
  deps.upsert({ ...up, deviceId });
  return { ...up, deviceId };
}

/**
 * The host this machine may send typechecks to and use for nothing else. It is kept apart from the host registry, which
 * makes a host part of the person's fleet: the daemon pushes logins to every registered host, mirrors the home setup
 * there, and spawns place sessions on it. Nobody agreed to that for a host Check found by itself, so only Check
 * (checkElsewhere's realDeps) and a run naming the host by id read this file.
 */
interface CheckHostFile { host?: CloudHost; /** Hosts a person removed: never added again. */ removed: string[] }

const checkHostPath = () => codecastPath("browser", "check-host.json");

function readCheckHostFile(): CheckHostFile {
  try {
    const f = JSON.parse(fs.readFileSync(checkHostPath(), "utf-8"));
    return { ...(f.host ? { host: f.host } : {}), removed: f.removed ?? [] };
  } catch {
    return { removed: [] };
  }
}

function writeCheckHostFile(f: CheckHostFile): void {
  const p = checkHostPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export const readCheckHost = (): CloudHost | undefined => readCheckHostFile().host;
export const saveCheckHost = (host: CloudHost): void => writeCheckHostFile({ ...readCheckHostFile(), host });

/** Take this machine's key back out of the host. False when the host could not be reached to do it. */
function takeKeyOut(host: CloudHost): boolean {
  if (!host.address) return false;
  const key = `'${ensureManagedKey(host.keyPath).replace(/'/g, `'\\''`)}'`;
  const script = `f=~/.ssh/authorized_keys; t=$(mktemp) && { grep -vxF ${key} "$f" > "$t"; [ $? -le 1 ]; } && cat "$t" > "$f" && rm -f "$t"`;
  return spawnSync("ssh", [...sshIdentity(host), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", sshDestination(toRemoteHost(host)), script], { timeout: 20_000, stdio: "ignore" }).status === 0;
}

/** Undo a check host: forgotten here, never added again, its key taken out. Null when `id` is not the check host. */
export function removeCheckHost(id: string, takeOut: (h: CloudHost) => boolean = takeKeyOut): { keyOut: boolean } | null {
  const f = readCheckHostFile();
  if (f.host?.id !== id) return null;
  writeCheckHostFile({ removed: [...new Set([...f.removed, id])] });
  return { keyOut: takeOut(f.host) };
}

export interface CheckAdoptDeps extends AdoptDeps {
  self: () => string;
  registered: () => CloudHost[];
  removed: () => string[];
  /** The host as AWS has it now, read-only. Throws AwsCliFailed when AWS gave no answer. */
  look: (h: CloudHost) => { state: HostState; address?: string; mac: boolean; sshOpen: boolean };
  /** Let the key in for one connection: the call that needs the access adoption rests on. */
  grant: (h: CloudHost, publicKey: string) => void;
}

const checkDeps: CheckAdoptDeps = {
  ...defaultDeps,
  upsert: saveCheckHost,
  self: thisDeviceId,
  registered: readHosts,
  removed: () => readCheckHostFile().removed,
  look: (h) => {
    const inst = awsDescribe(h);
    if (!inst) return { state: "missing", mac: false, sshOpen: false };
    const { state, address, platform } = ec2Inspection(inst);
    return { state, address, mac: platform === "darwin", sshOpen: state === "running" && sshOpenToAll(h, inst) };
  },
  grant: (h, publicKey) => hostProvider(h).grantKey!(h, publicKey),
};

/** AWS's error code. Its full words can name the account and the user, and a run record is the team's to read. */
const awsCode = (message: string) => /\(([A-Za-z0-9.]+)\) when calling/.exec(message)?.[1];

/** Why this machine has no AWS access at all, or null when the failure was one call's or one host's. */
export function noAwsAccess(message: string): string | null {
  if (/not installed/.test(message)) return "the aws CLI is not installed";
  if (/Unable to locate credentials|config profile .* could not be found/i.test(message)) return "no credentials";
  if (/sso.*(expired|token)|token has expired/i.test(message)) return "its AWS sign-in expired";
  const code = awsCode(message);
  return code && /^(UnauthorizedOperation|AccessDenied(Exception)?|AuthFailure|ExpiredToken(Exception)?|RequestExpired|InvalidClientTokenId|UnrecognizedClient(Exception)?|SignatureDoesNotMatch|OptInRequired)$/.test(code) ? code : null;
}

const openToChecks = (d: HostDeviceRow) => d.cloud_host?.provider === "aws" && !d.reserved_for?.trim();

/** The check host saved earlier, while it is still this person's and reserved for nothing. With the server out of reach, the last answer stands. */
export async function currentCheckHost(devices: () => Promise<HostDeviceRow[]> = serverDevices): Promise<CloudHost | undefined> {
  const host = readCheckHost();
  if (!host) return undefined;
  const rows = await devices().catch(() => null);
  return !rows || rows.some((d) => d.cloud_host?.instance_id === host.id && openToChecks(d)) ? host : undefined;
}

/**
 * One host for a machine that has none, so its Check has somewhere to send a typecheck: a cloud host this same person's
 * account runs (listDevices returns no one else's), saved for checks alone (saveCheckHost). Nobody is watching, so the
 * host must be running already and its SSH already open: nothing is started, rebooted or opened to get in. With no AWS
 * access here it stops and says so. `why` is what a stop shows; a machine with any host registered is left as it is.
 */
export async function adoptForCheck(log: (line: string) => void, deps: CheckAdoptDeps = checkDeps): Promise<{ adopted?: { machine: string; host: string; id: string }; why?: string }> {
  if (deps.registered().length) return {};
  const self = deps.self();
  let devices: HostDeviceRow[];
  try {
    devices = await deps.devices();
  } catch {
    return { why: "your machines could not be listed" };
  }
  const removed = deps.removed();
  const cands = devices.filter((d) => d.device_id !== self && openToChecks(d) && d.cloud_host!.state === "running" && !removed.includes(d.cloud_host!.instance_id));
  if (!cands.length) return { why: "none of your other machines is a running AWS host open to checks" };
  const whys: string[] = [];
  for (const d of cands) {
    const { instance_id: id, region } = d.cloud_host!;
    const name = d.label ?? id;
    try {
      const host: CloudHost = { id, provider: "aws", region: region ?? "us-west-2", platform: "linux", user: "ubuntu", keyPath: "", deviceId: d.device_id };
      const now = deps.look(host);
      const no = now.state === "missing" ? "is not in the AWS account this machine reaches" : now.state !== "running" ? `is ${now.state}` : now.mac ? "is a Mac" : !now.sshOpen || !now.address ? "does not admit SSH from here" : null;
      if (no) { whys.push(`${name} ${no}`); continue; }
      deps.grant(host, deps.key().pub);
      await adoptHostForDevice(d.device_id, log, { ...deps, devices: async () => devices, up: (h, p, ph, o) => deps.up(h, p, ph, { ...o, runningAt: now.address }) });
      return { adopted: { machine: devices.find((x) => x.device_id === self)?.label ?? os.hostname(), host: `${name} (${id})`, id } };
    } catch (err) {
      const aws = err instanceof AwsCliFailed;
      const none = aws ? noAwsAccess(err.message) : null;
      if (none) return { why: `this machine has no AWS access to add one (${none})` };
      whys.push(aws ? `AWS gave no access to ${name} (${awsCode(err.message) ?? "the call failed"})` : `${name} did not let this machine in`);
    }
  }
  return { why: whys.join(", ") };
}
