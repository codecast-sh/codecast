import { patchHost, type CloudHost } from "../../browser/cloudHost.js";
import { aws, ec2State } from "./aws.js";
import type { HostBoot, HostBootHooks } from "./types.js";

export class HostGone extends Error {
  constructor(host: CloudHost) {
    super(
      `host ${host.id} no longer exists (terminated, or deleted outside codecast).\n` +
        `  Remove it with: cast hosts rm ${host.id}`,
    );
    this.name = "HostGone";
  }
}

/**
 * AWS refused to start the instance for a reason a retry cannot change: the
 * account itself is blocked (a suspended or unverified account answers every
 * StartInstances with "(Blocked)" while its stopped instances still exist).
 * Like HostGone, the host is out of reach until a person fixes the account,
 * so a caller that only needed the host for its files can go on without it.
 */
export class HostCannotStart extends Error {
  constructor(host: CloudHost, detail: string) {
    super(`${host.id} cannot be started: ${detail}`);
    this.name = "HostCannotStart";
  }
}

/** The host is unreachable for good: terminated, or its account will not start it. */
export function hostUnreachable(err: unknown): boolean {
  return err instanceof HostGone || err instanceof HostCannotStart;
}

const ACCOUNT_REFUSAL = /\(Blocked\)|not recognized as a valid account/;

/** Keep, or clear, the refusal on the host's registry entry: the daemon's automatic wake reads it there and waits (cloud/autoWake.ts). */
function noteRefusal(host: CloudHost, startRefused: CloudHost["startRefused"]): void {
  if (!startRefused && !host.startRefused) return;
  try {
    patchHost(host.id, { startRefused });
  } catch {
    // A registry that cannot be written costs one early retry, never the reason the start failed.
  }
}

/**
 * Make sure the host's security group admits SSH from wherever we are.
 *
 * The group used to pin port 22 to the laptop's /32. That failed twice in one
 * afternoon, and the second failure is the instructive one: on a mobile
 * network the address a web probe reports (checkip: 172.56.161.83) was NOT
 * the address the SSH flow left from (sshd saw 172.56.35.173) — carrier NAT
 * hands out egress addresses per flow, so no probe can learn the right /32
 * and the rule cannot be made to converge. Both times the symptom was an SSH
 * timeout that read as "the host is broken".
 *
 * So the rule is key-only SSH from anywhere — the ordinary EC2 posture. The
 * key is the boundary (the Ubuntu image ships with password auth off), and
 * nothing else on the box listens publicly: CDP and the screen stream bind to
 * loopback and are reached through that same SSH. Manual entries in the group
 * are left alone; only our own tagged rules are managed.
 *
 * A person who wants the pinned address anyway tags the group
 * codecast:ssh=pinned. Its rules are then theirs: nothing here writes to it,
 * and an SSH timeout says the group is pinned and how to move the address
 * (sshBlock), since that is the failure above coming back.
 */
const AUTO_RULE_TAG = "codecast-auto";
const ANYWHERE = "0.0.0.0/0";

const PIN_TAG = { Key: "codecast:ssh", Value: "pinned" };

interface SshGroup {
  id: string;
  pinned: boolean;
  /** Its rules for port 22 alone, as AWS lists them. */
  rules: any[];
  /** Every rule that lets SSH in, a wider port range or "all traffic" included. */
  admitting: any[];
}

/** The host's security group as AWS has it now. Throws when AWS refuses the read, which is also how its tags arrive. */
function sshGroup(host: CloudHost, inst: any): SshGroup | null {
  const id = groupIdOf(inst);
  if (!id) return null;
  const sg = aws(["ec2", "describe-security-groups", "--group-ids", id], host.region, host.profile)?.SecurityGroups?.[0];
  const all: any[] = sg?.IpPermissions ?? [];
  return {
    id,
    pinned: (sg?.Tags ?? []).some((t: any) => t.Key === PIN_TAG.Key && t.Value === PIN_TAG.Value),
    rules: all.filter((p) => p.IpProtocol === "tcp" && p.FromPort === 22 && p.ToPort === 22),
    admitting: all.filter((p) => p.IpProtocol === "-1" || (p.IpProtocol === "tcp" && p.FromPort <= 22 && p.ToPort >= 22)),
  };
}

const groupIdOf = (inst: any): string | undefined => inst?.SecurityGroups?.[0]?.GroupId;
const rangesOf = (group: SshGroup): Array<{ CidrIp: string; Description?: string }> => group.rules.flatMap((p) => p.IpRanges ?? []);
const detailOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Whether the host's security group already admits SSH from anywhere, so healSecurityGroup has nothing to open. Read-only. */
export function sshOpenToAll(host: CloudHost, inst: any): boolean {
  const group = sshGroup(host, inst);
  return !!group && rangesOf(group).some((r) => r.CidrIp === ANYWHERE);
}

export function healSecurityGroup(host: CloudHost, onProgress: (m: string) => void, inst: any): void {
  if (host.platform === "darwin") return;
  let group: SshGroup | null;
  try {
    group = sshGroup(host, inst);
  } catch (err) {
    onProgress(`left the SSH rules of ${groupIdOf(inst)} alone: AWS did not say whether it is pinned (${detailOf(err)})`);
    return;
  }
  if (!group || group.pinned) return;
  try {
    const ranges = rangesOf(group);
    if (!ranges.some((x) => x.CidrIp === ANYWHERE)) {
      onProgress("allowing key-only SSH from anywhere (a pinned address cannot follow a laptop across networks)");
      aws(
        ["ec2", "authorize-security-group-ingress", "--group-id", group.id, "--ip-permissions",
         JSON.stringify([{ IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: ANYWHERE, Description: AUTO_RULE_TAG }] }])],
        host.region, host.profile,
      );
    }
    // Retire the per-network /32s this code added before it learned better.
    const stale = ranges.filter((x) => x.Description === AUTO_RULE_TAG && x.CidrIp !== ANYWHERE);
    if (stale.length) {
      aws(
        ["ec2", "revoke-security-group-ingress", "--group-id", group.id, "--ip-permissions",
         JSON.stringify([{ IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: stale.map((x) => ({ CidrIp: x.CidrIp })) }])],
        host.region, host.profile,
      );
    }
  } catch {
    // Healing is best-effort: if the rule is already right, SSH works anyway,
    // and if AWS says no we will find out from the SSH wait loop's error.
  }
}

/**
 * What the host's firewall may have to do with an SSH timeout: a pinned group
 * admits one address, and a laptop on another network times out against it
 * exactly as it would against a dead host. Undefined when the group is not
 * pinned. Read-only. Two lines, the reason first: the daemon's wake report
 * keeps an error's last two (cloud/hostReports.ts).
 */
export function sshBlock(host: CloudHost, inst: any): string | undefined {
  let group: SshGroup | null;
  try {
    group = sshGroup(host, inst);
  } catch (err) {
    return `could not read the SSH rules of ${groupIdOf(inst)}, so it may be pinned to another address (${detailOf(err)})`;
  }
  if (!group?.pinned) return undefined;
  const admitted = group.admitting.flatMap((p) => [
    ...(p.IpRanges ?? []).map((r: any) => r.CidrIp), ...(p.Ipv6Ranges ?? []).map((r: any) => r.CidrIpv6),
    ...(p.PrefixListIds ?? []).map((r: any) => r.PrefixListId), ...(p.UserIdGroupPairs ?? []).map((r: any) => r.GroupId),
  ]);
  const rule = (verb: string, cidr: string) =>
    `\`aws ec2 ${verb}-security-group-ingress --group-id ${group.id} --protocol tcp --port 22 --cidr ${cidr} --region ${host.region}${host.profile ? ` --profile ${host.profile}` : ""}\``;
  const old = rangesOf(group).map((r) => r.CidrIp);
  return [
    `its security group ${group.id} is pinned (tag ${PIN_TAG.Key}=${PIN_TAG.Value}) and admits SSH ${admitted.length ? `only from ${admitted.join(", ")}` : "from no address"}, so codecast left it as it is`,
    `If this machine's public address has changed, admit the new one with ${rule("authorize", "<this machine's address>/32")}${old.length ? `, then remove the old one with ${rule("revoke", old.length === 1 ? old[0]! : "<the old address>")}` : ""}`,
  ].join("\n");
}

export async function bootEc2(
  host: CloudHost,
  ops: { describe: () => any; start: () => void; healSecurityGroup: boolean },
  { onProgress, onPhase }: HostBootHooks,
): Promise<HostBoot> {
  let inst = ops.describe();
  let { state, address } = ec2State(inst);
  if (state === "missing") throw new HostGone(host);
  const wasRunning = state === "running";

  if (state === "stopped") {
    onProgress(`starting ${host.id}`);
    try {
      ops.start();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (!ACCOUNT_REFUSAL.test(detail)) throw err;
      noteRefusal(host, { at: Date.now(), detail: detail.replace(/\s+/g, " ").trim().slice(0, 500) });
      throw new HostCannotStart(host, detail);
    }
    state = "pending";
    onPhase("booting");
  }

  const bootMinutes = host.platform === "darwin" ? 25 : 3;
  const deadline = Date.now() + bootMinutes * 60_000;
  while (state !== "running") {
    if (Date.now() > deadline) throw new Error(`${host.id} did not reach "running" within ${bootMinutes} minutes`);
    await new Promise((r) => setTimeout(r, 4000));
    inst = ops.describe();
    ({ state, address } = ec2State(inst));
    if (state === "missing") throw new HostGone(host);
  }
  noteRefusal(host, undefined);

  if (!address) throw new Error(`${host.id} is running but has no public address`);
  if (!wasRunning) onPhase("running");

  if (ops.healSecurityGroup) healSecurityGroup(host, onProgress, inst);
  return { address, wasRunning };
}
