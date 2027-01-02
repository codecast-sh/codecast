import { createHash } from "node:crypto";
import { poolFields } from "../browser/poolHost.js";
import { CLOUD_HOST_OFFERED_SIZES, cloudHostTooSmall } from "@codecast/shared/contracts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Option, type Command } from "commander";
import { describeInstance, readHosts, upsertHost, type CloudHost } from "../browser/cloudHost.js";
import { hostProvider } from "./providers/registry.js";
import { readRepoNeed } from "../repoNeed.js";
import { serverDevices } from "./adopt.js";
import { sizeFor } from "../cloud/hostHeadroom.js";
import { cwdGitRoot } from "../cloud/hostGit.js";
import { machinePoolName, nextPoolHostName } from "@codecast/shared/contracts";
import { aws, BASE_IMAGE_LOGIN, cloneResetUserData, IMAGE_TAG, instanceTypeInfo, latestBaseImage, listImages, ubuntuImage } from "./image.js";

export interface CreateHostOptions {
  /** A registered host whose region, network, key and profile the new one copies. */
  like?: string;
  clean?: boolean;
  poolTeam?: string;
  poolName?: string;
  name: string;
  key: string;
  keyName: string;
  region: string;
  profile?: string;
  image?: string;
  type?: string;
  subnet: string;
  securityGroup: string;
  dedicatedHost?: string;
  user?: string;
  disk?: string;
  dryRun?: boolean;
  provision?: boolean;
  /** Registered as autoscale's own, before provisioning, so a concurrent placement counts it. */
  autoscaled?: boolean;
  idle?: string;
  provider?: string;
  maxRun?: string;
}

/** Idle minutes as `cast hosts provision --idle` takes them: a nonnegative whole number. */
export function checkIdleMinutes(idle: string): void {
  if (!/^\d+$/.test(idle) || !Number.isSafeInteger(Number(idle))) throw new Error("Idle minutes must be a nonnegative whole number");
}

/**
 * The `cast hosts provision` run that `add --provision` and `create` end in.
 * --idle rides along, so a new host never starts on the 20-minute default
 * and stops itself before it can be provisioned again with the limit wanted.
 */
export function provisionArgv(id: string, o: { idle?: string; serviceUser?: string }): string[] {
  return ["provision", id, ...(o.idle !== undefined ? ["--idle", o.idle] : []), ...(o.serviceUser ? ["--service-user", o.serviceUser] : [])];
}

/** A Linux host's size when neither --type nor the repo's [host] memory_gb says otherwise: the smallest offered. */
export const LINUX_DEFAULT_TYPE: string = CLOUD_HOST_OFFERED_SIZES[0].type;

/** The disk a new host gets when nobody names one, in GiB: the usual size, or its image's when that is larger, since AWS refuses a disk smaller than the image. */
export function defaultDiskGb(platform: string, imageGb?: number): number {
  return Math.max(platform === "mac" ? 200 : 80, imageGb ?? 0);
}

/**
 * Whether the machine AWS answered with is this command's own launch, so its
 * first boot still has to be set up. A launch request repeated with the same
 * client token returns the machine it made the first time, which may have been
 * renamed and in use since: one already registered, or older than the request, is not new.
 */
export function launchedNow(instance: { InstanceId?: string; LaunchTime?: string }, registered: Pick<CloudHost, "id">[], requestedAt: number): boolean {
  const launched = Date.parse(instance.LaunchTime ?? "");
  // This machine's clock and AWS's can differ a little.
  return launched >= requestedAt - 60_000 && !registered.some((h) => h.id === instance.InstanceId);
}

export function createHostPlan(platform: string, options: CreateHostOptions, memoryGb?: number) {
  if (platform !== "linux" && platform !== "mac") throw new Error("Choose linux or mac");
  if (platform === "linux" && options.user && options.user !== "ubuntu" && options.provision !== false) throw new Error("Linux provisioning requires the ubuntu SSH user");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(options.name)) throw new Error("Name must be 1–63 letters, numbers, dots, dashes or underscores");
  if (!/^ami-[a-f0-9]+$/.test(options.image ?? "")) throw new Error("Provide an AWS AMI id with --image, or capture a host first with cast hosts image");
  if (!/^subnet-[a-f0-9]+$/.test(options.subnet) || !/^sg-[a-f0-9]+$/.test(options.securityGroup)) throw new Error("Provide the subnet and SSH security group ids");
  const type = options.type ?? (platform === "mac" ? "mac2.metal" : LINUX_DEFAULT_TYPE);
  if (!/^[a-z0-9-]+\.[a-z0-9]+$/.test(type)) throw new Error("Invalid instance type");
  if (/^mac\d|^mac-/.test(type) !== (platform === "mac")) throw new Error("Instance type must match Linux or Mac");
  const small = platform === "linux" && cloudHostTooSmall(type, memoryGb);
  if (small) throw new Error(small);
  if (platform === "mac" && !/^h-[a-f0-9]+$/.test(options.dedicatedHost ?? "")) throw new Error("Mac needs --dedicated-host <host-id>; allocate a matching AWS dedicated host first (24-hour minimum charge)");
  if (platform === "linux" && options.dedicatedHost) throw new Error("--dedicated-host is for Mac machines");
  const disk = Number(options.disk ?? defaultDiskGb(platform));
  if (!Number.isInteger(disk) || disk < 30 || disk > 16384) throw new Error("Disk size must be a whole number from 30 to 16384 GiB");
  const args = ["ec2", "run-instances", "--image-id", options.image!, "--instance-type", type,
    "--key-name", options.keyName, "--subnet-id", options.subnet, "--security-group-ids", options.securityGroup,
    "--associate-public-ip-address",
    "--count", "1", "--metadata-options", "HttpTokens=required,HttpEndpoint=enabled",
    "--instance-initiated-shutdown-behavior", "stop",
    "--tag-specifications", JSON.stringify([{ ResourceType: "instance", Tags: [{ Key: "Name", Value: options.name }, { Key: "managed-by", Value: "codecast" }] }]),
    ...(options.dedicatedHost ? ["--placement", `Tenancy=host,HostId=${options.dedicatedHost}`] : []),
  ];
  const clientToken = createHash("sha256").update(JSON.stringify([options.region, options.profile, args, disk])).digest("hex");
  const tagsIndex = args.indexOf("--tag-specifications") + 1;
  const tags = JSON.parse(args[tagsIndex]!);
  tags[0].Tags.push({ Key: "codecast-launch-token", Value: clientToken });
  args[tagsIndex] = JSON.stringify(tags);
  args.push("--client-token", clientToken);
  return { platform: platform === "mac" ? "darwin" as const : "linux" as const, type, disk, clientToken, args,
    billing: platform === "mac" ? "Dedicated Mac host charges continue while stopped, with a 24-hour minimum. Storage is separate." : "Compute is billed while running. Storage remains billed while stopped." };
}

/**
 * Fill a launch from an existing host: same region, profile, subnet, security
 * group and key pair, so "another one like this" needs nothing but a size.
 * Options already given win; `name` is the pool's next (nextHostName). Pure over the host's registry entry and its
 * EC2 description, for tests.
 */
export function optionsLike(options: Partial<CreateHostOptions>, host: CloudHost, inst: any, name: string): CreateHostOptions {
  if (!hostProvider(host).clones) throw new Error(`${host.id} is not an AWS host`);
  if (!inst) throw new Error(`AWS has no instance ${host.id}`);
  const sg = inst.SecurityGroups?.[0]?.GroupId;
  if (!inst.SubnetId || !sg || !inst.KeyName) throw new Error(`${host.id} has no subnet, security group or key pair to copy`);
  return {
    ...options,
    name: options.name ?? name,
    key: options.key ?? host.keyPath,
    keyName: options.keyName ?? inst.KeyName,
    subnet: options.subnet ?? inst.SubnetId,
    securityGroup: options.securityGroup ?? sg,
    region: options.region ?? host.region,
    ...(options.profile ?? host.profile ? { profile: options.profile ?? host.profile } : {}),
  };
}

type NamedDevice = { device_id?: string; display_name?: string | null; cloud_host?: { name?: string | null } | null };

/**
 * What a new machine is called when nobody names it: the next number in the
 * pool of the host it copies ("union-line-7" from Union Line 3) when both are
 * the same kind of machine, else of
 * codecast's own ("codecast-worker-9", "codecast-mac-3"), which every screen
 * shows as "Codecast Worker 9". Counts the machines codecast lists and the
 * instances AWS has, since either may hold a number the other does not know;
 * AWS alone answers when the server is out of reach.
 */
export async function nextHostName(platform: string, opts: { region: string; profile?: string }, like?: { deviceId?: string; name?: string; platform?: string }, deps = { devices: serverDevices as () => Promise<NamedDevice[]>, aws }): Promise<string> {
  const devices = await deps.devices().catch(() => []);
  const copied = like?.deviceId ? devices.find((d) => d.device_id === like.deviceId) : undefined;
  const sameKind = !like || (like.platform === "darwin") === (platform === "mac");
  const named = (sameKind ? [copied?.display_name, copied?.cloud_host?.name, like?.name] : [])
    .map((name) => name && machinePoolName({ label: "", platform: "", cloud_host: { name } })?.toLowerCase().replace(/\s+/g, "-"))
    .find((slug) => slug && /^[a-z0-9][a-z0-9-]{0,50}$/.test(slug));
  const pool = named || (platform === "mac" ? "codecast-mac" : "codecast-worker");
  const instances = (deps.aws(opts, ["ec2", "describe-instances", "--filters", `Name=tag:Name,Values=${pool}-*`]).Reservations ?? []).flatMap((r: any) => r.Instances ?? []);
  return nextPoolHostName(pool, [
    ...devices.flatMap((d) => [d.display_name, d.cloud_host?.name]),
    ...instances.map((i: any) => i.Tags?.find((t: { Key: string }) => t.Key === "Name")?.Value),
  ]);
}

export function registerHostCreateCommand(hosts: Command): void {
  hosts.command("create <platform>")
    .description("Launch an AWS Linux or Mac instance, register it, and set it up for sessions. From an image: for additional machines only, never to bring back a lost one, because it clears worktrees and snapshot refs from the copy")
    .option("--like <host>", "Copy region, network, key and profile from this registered host (cast hosts ls)")
    .option("--name <name>", "Unique machine name; rerunning reuses its existing instance (default with --like: the next number in that host's pool)")
    .option("--image <ami>", "Ubuntu 24.04 AMI of the instance type's architecture, or macOS AMI matching the dedicated host (default: the newest image from cast hosts image, else codecast's public base image; Canonical's arm64 Ubuntu for a Graviton type)")
    .option("--key <path>", "Local SSH private key")
    .option("--key-name <name>", "Matching AWS key pair name")
    .option("--subnet <id>", "Subnet with public internet access")
    .option("--security-group <id>", "Security group allowing SSH from this machine")
    .option("--region <name>", "AWS region (default: us-west-2)")
    .option("--profile <name>", "AWS credentials profile")
    .option("--type <type>", `Instance type (Linux: the smallest that fits this repo's [host] memory_gb, else ${LINUX_DEFAULT_TYPE}; Mac: mac2.metal)`)
    .option("--dedicated-host <id>", "Existing dedicated host for Mac, matching the instance type and subnet zone")
    .option("--user <name>", "SSH user (Linux: ubuntu; Mac: ec2-user)")
    .option("--disk <gib>", "Encrypted root disk size (Linux: 80 GiB; Mac: 200 GiB; the image's own when larger)")
    .option("--dry-run", "Print the launch plan without creating or changing anything")
    .option("--no-provision", "Register the instance without installing Codecast")
    .addOption(new Option("--autoscaled", "Mark the host as added by autoscale").hideHelp())
    .addOption(new Option("--clean", "Start from a base image, never from an image captured off another host; on Linux, plain Ubuntu").hideHelp())
    .addOption(new Option("--pool-team <id>", "The team of the pool it is being added to").hideHelp())
    .addOption(new Option("--pool-name <name>", "The pool it is being added to").hideHelp())
    .option("--idle <minutes>", "Provision with this idle auto-stop, in minutes (0 disables; default 20)")
    .addOption(new Option("--provider <name>", "Where the host runs").choices(["aws", "namespace"]).default("aws"))
    .option("--max-run <duration>", "With --provider namespace, the hard run limit of the account's Devbox, e.g. 4h, 90m, 1h30m")
    .action(async (platform: string, given: CreateHostOptions) => {
      if (given.provider === "namespace") return (await import("./namespaceCli.js")).createNamespaceHost(hosts, platform, given);
      if (given.maxRun !== undefined) throw new Error("--max-run is for --provider namespace");
      let options = given;
      if (given.like) {
        const like = readHosts().find((h) => h.id === given.like);
        if (!like) throw new Error(`no registered host ${given.like} (cast hosts ls)`);
        const inst = describeInstance({ ...like, profile: given.profile ?? like.profile });
        options = optionsLike(given, like, inst, given.name ?? await nextHostName(platform, { region: given.region ?? like.region, profile: given.profile ?? like.profile },
          { deviceId: like.deviceId, platform: like.platform, name: inst?.Tags?.find((t: { Key: string }) => t.Key === "Name")?.Value }));
        console.log(`Copying ${like.id}: ${options.region} · ${options.subnet} · ${options.securityGroup} · key ${options.keyName}`);
      }
      options.region ??= "us-west-2";
      const missing = (["name", "key", "keyName", "subnet", "securityGroup"] as const).filter((k) => !options[k]);
      if (missing.length) throw new Error(`Missing ${missing.map((k) => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`).join(", ")} (or pass --like <host> to copy them)`);
      if (options.idle !== undefined) checkIdleMinutes(options.idle);
      let fromBase = false;
      // Graviton (r8g, t4g…) runs arm64: codecast's own images are x86_64, so it starts from Canonical's arm64 Ubuntu.
      const info = platform === "linux" && options.type ? instanceTypeInfo(options, options.type) : undefined;
      const arm = info?.arm ?? false;
      if (!options.image) {
        const imagePlatform = platform === "mac" ? "darwin" : "linux";
        const latest = arm || options.clean ? undefined : listImages(options, imagePlatform)[0];
        const base = latest ? null : arm ? ubuntuImage(options, "arm64") : options.clean && imagePlatform === "linux" ? ubuntuImage(options) : latestBaseImage(options, imagePlatform) ?? (imagePlatform === "linux" ? ubuntuImage(options) : null);
        if (!latest && !base) throw new Error("No codecast image yet: pass --image <ami>, or capture a prepared host with cast hosts image <id>");
        if (latest) {
          options.image = latest.id;
          console.log(`Launching from ${latest.name} (${latest.id}), captured ${latest.created}${latest.source ? ` from ${latest.source}` : ""}`);
        } else {
          options.image = base!.id;
          fromBase = true;
          console.log(`Launching from ${base!.name.startsWith("codecast-") ? "codecast's base image " : ""}${base!.name} (${base!.id})`);
        }
      }
      if (platform === "linux" && !options.type) {
        // Sized to what the repo here says its sessions need, so they can typecheck and run its dev server there.
        const root = cwdGitRoot();
        const need = readRepoNeed(root);
        const sized = sizeFor(need, LINUX_DEFAULT_TYPE);
        if (need && sized !== LINUX_DEFAULT_TYPE) {
          options.type = sized;
          console.log(`Sizing to ${sized}: ${path.basename(root!)} needs ${need.memoryBytes / 1024 ** 3} GB ([host] memory_gb); pass --type to choose another`);
        }
      }
      const image = aws(options, ["ec2", "describe-images", "--image-ids", options.image]).Images?.[0];
      if (!image?.RootDeviceName) throw new Error("The AMI has no root device");
      const minimumDisk = image.BlockDeviceMappings?.find((mapping: { DeviceName: string }) => mapping.DeviceName === image.RootDeviceName)?.Ebs?.VolumeSize;
      options.disk ??= String(defaultDiskGb(platform, minimumDisk));
      const plan = createHostPlan(platform, options, info?.memoryGb);
      const keyPath = path.resolve(options.key.replace(/^~(?=\/)/, os.homedir()));
      if (options.dryRun) {
        console.log(JSON.stringify({ ...plan, region: options.region, profile: options.profile, keyPath }, null, 2));
        return;
      }
      if (!fs.statSync(keyPath).isFile()) throw new Error(`SSH key is not a file: ${keyPath}`);
      const existing = aws(options, ["ec2", "describe-instances", "--filters", `Name=tag:Name,Values=${options.name}`, "Name=tag:managed-by,Values=codecast", "Name=instance-state-name,Values=pending,running,stopping,stopped"])
        .Reservations?.flatMap((reservation: any) => reservation.Instances ?? []) ?? [];
      if (existing.length > 1) throw new Error(`More than one machine is named ${options.name}; use cast hosts add with its instance id`);
      let instance = existing[0];
      let launched = false;
      if (instance && instance.Tags?.find((tag: { Key: string }) => tag.Key === "codecast-launch-token")?.Value !== plan.clientToken) throw new Error(`Existing machine ${options.name} has different or unverified launch settings; choose another name or register its instance id`);
      if (!instance) {
        if (typeof minimumDisk === "number" && plan.disk < minimumDisk) throw new Error(`This AMI needs at least ${minimumDisk} GiB; increase --disk before launching`);
        if (platform === "linux" && (image.Architecture === "arm64") !== arm) throw new Error(`${options.image} is a ${image.Architecture} image and ${options.type ?? "the instance type"} runs ${arm ? "arm64" : "x86_64"}: pick an image of the same architecture`);
        if (arm) console.log("arm64 host: everything but a browser of its own (Google ships Chrome for x86_64 Linux only), so cast browser is unavailable there");
        console.log(plan.billing);
        // A codecast image is another host's disk: the clone makes itself its own machine before its daemon starts.
        const clone = image.Tags?.some((t: { Key: string; Value: string }) => t.Key === IMAGE_TAG.Key && t.Value === IMAGE_TAG.Value);
        const requestedAt = Date.now();
        const userData = clone ? ["--user-data", cloneResetUserData(options.user ?? (platform === "mac" ? "ec2-user" : "ubuntu"))] : [];
        instance = aws(options, [...plan.args, ...userData, "--block-device-mappings", JSON.stringify([{ DeviceName: image.RootDeviceName, Ebs: { VolumeSize: plan.disk, VolumeType: "gp3", Encrypted: true, DeleteOnTermination: true } }])]).Instances?.[0];
        if (!instance?.InstanceId) throw new Error("AWS did not return an instance id; inspect the AWS console before retrying");
        launched = launchedNow(instance, readHosts(), requestedAt);
      }
      // EC2 lists a new instance a few seconds after run-instances returns it;
      // until then a lookup says it does not exist, and provisioning would
      // give it up as deleted (autoscale's first real launch, 2026-10-14).
      aws(options, ["ec2", "wait", "instance-exists", "--instance-ids", instance.InstanceId]);
      const previous = readHosts().find((entry) => entry.id === instance.InstanceId);
      const host: CloudHost = { ...previous, id: instance.InstanceId, provider: "aws", region: options.region,
        profile: options.profile, platform: plan.platform, keyPath, user: options.user ?? (platform === "mac" ? "ec2-user" : "ubuntu"), address: instance.PublicIpAddress,
        setupUnfinished: true, firstSetup: launched || (previous?.setupUnfinished && previous.firstSetup) || undefined, ...poolFields(options) };
      upsertHost(host);
      console.log(`Registered ${host.id}. Resume setup with: cast hosts provision ${host.id}`);
      // The base image's desktop, grants and autologin belong to its managed login.
      if (options.provision !== false) await hosts.parseAsync(provisionArgv(host.id, { idle: options.idle, serviceUser: fromBase && platform === "mac" ? BASE_IMAGE_LOGIN : undefined }), { from: "user" });
    });
}
