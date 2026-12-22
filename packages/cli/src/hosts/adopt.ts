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

import * as os from "node:os";
import { ensureUp, readHosts, upsertHost, type CloudHost, type HostState } from "../browser/cloudHost.js";
import { ensureManagedKey, managedKeyPath } from "../cloud/env/managedHost.js";
import { deviceId as thisDeviceId } from "../remote/device.js";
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

export interface CheckAdoptDeps extends AdoptDeps {
  self: () => string;
  registered: () => CloudHost[];
  /** The host as AWS has it now, read-only. Throws AwsCliFailed when this machine cannot ask. */
  look: (h: CloudHost) => { state: HostState; mac: boolean; sshOpen: boolean };
  /** Let the key in for one connection: the call that needs the access adoption rests on. */
  grant: (h: CloudHost, publicKey: string) => void;
}

const checkDeps: CheckAdoptDeps = {
  ...defaultDeps,
  self: thisDeviceId,
  registered: readHosts,
  look: (h) => {
    const inst = awsDescribe(h);
    if (!inst) return { state: "missing", mac: false, sshOpen: false };
    const { state, platform } = ec2Inspection(inst);
    return { state, mac: platform === "darwin", sshOpen: state === "running" && sshOpenToAll(h, inst) };
  },
  grant: (h, publicKey) => hostProvider(h).grantKey!(h, publicKey),
};

/** Why AWS was out of reach, short: its own words can name the account and the user, and a run record is the team's to read. */
export function awsWhy(message: string): string {
  if (/not installed/.test(message)) return "the aws CLI is not installed";
  if (/Unable to locate credentials|could not be found/i.test(message)) return "no credentials";
  return /\(([A-Za-z.]+)\) when calling/.exec(message)?.[1] ?? "the aws CLI failed";
}

/**
 * One host for a machine that has none, so its Check has somewhere to send a typecheck: a cloud host this same person's
 * account runs (listDevices returns no one else's). Nobody is watching, so it does less than a move's adoption: the host
 * must be running already and its SSH already open, and nothing is started, rebooted or opened to get in. With no AWS
 * access here it stops and says so. `why` is what a stop shows; a machine with any host registered is left as it is.
 */
export async function adoptForCheck(log: (line: string) => void, deps: CheckAdoptDeps = checkDeps): Promise<{ adopted?: { machine: string; host: string }; why?: string }> {
  if (deps.registered().length) return {};
  const self = deps.self();
  let devices: HostDeviceRow[];
  try {
    devices = await deps.devices();
  } catch {
    return { why: "your machines could not be listed" };
  }
  const cands = devices.filter((d) => d.device_id !== self && d.cloud_host?.provider === "aws" && d.cloud_host.state === "running" && !d.reserved_for?.trim());
  if (!cands.length) return { why: "none of your other machines is a running AWS host open to any work" };
  const whys: string[] = [];
  for (const d of cands) {
    const { instance_id: id, region } = d.cloud_host!;
    const name = d.label ?? id;
    try {
      const key = deps.key();
      const host: CloudHost = { id, provider: "aws", region: region ?? "us-west-2", platform: "linux", user: "ubuntu", keyPath: key.path, deviceId: d.device_id };
      const now = deps.look(host);
      const no = now.state === "missing" ? "is not in the AWS account this machine reaches" : now.state !== "running" ? `is ${now.state}` : now.mac ? "is a Mac" : !now.sshOpen ? "does not admit SSH from here" : null;
      if (no) { whys.push(`${name} ${no}`); continue; }
      deps.grant(host, key.pub);
      await adoptHostForDevice(d.device_id, log, { ...deps, devices: async () => devices, up: (h, p, ph, o) => deps.up(h, p, ph, { ...o, reboot: false }) });
      return { adopted: { machine: devices.find((x) => x.device_id === self)?.label ?? os.hostname(), host: `${name} (${id})` } };
    } catch (err) {
      if (err instanceof AwsCliFailed) return { why: `this machine has no AWS access to add one (${awsWhy(err.message)})` };
      whys.push(`${name} did not let this machine in`);
    }
  }
  return { why: whys.join(", ") };
}
