/**
 * `cast hosts logins <id>`: which of this laptop's logins travel to a host,
 * and which of its AWS profiles. The setting lives on the host's registry
 * entry (CloudHost.logins), rides onto the RemoteHost every push path dials
 * (toRemoteHost), and collectAgentAuthBundle leaves out what it turns off.
 */
import type { Command } from "commander";
import { fmt, icons } from "../colors.js";
import { hostReservations, patchHost, reachableRemoteHosts, resolveCloudHost, takesOptInLogins, type CloudHost } from "../browser/cloudHost.js";
import { execFileAsync } from "../proc.js";
import { describeHostLogins, HOST_LOGIN_NAMES, hostLoginSetting, hostLoginTravels, laptopHome, OPT_IN_LOGINS, OPT_IN_RISK, readHostAwsProfiles, readLocalAwsProfileNames } from "../remote/agentAuth.js";
import { awsProfileChange, awsProfileNames, codecastServerTime, type AwsProfileSetting } from "../remote/awsProfiles.js";
import { convexUrlOf } from "../remote/convexClient.js";
import { copiesToEntry } from "../remote/recordsHost.js";
import { sshBase, sshDestination } from "../remote/session-move.js";
import { registerHostSignOutCommand } from "./signOut.js";

/** `names`: the profiles. `own`: the files no laptop pushed, which a push keeps (agentAuthReceiver.py.ts). */
export interface HostAws { names: string[]; own: string[] }

export interface HostLoginsDeps {
  /** What the host's ~/.aws holds, or null when it did not answer (it is never woken for this). */
  hostAws: (h: CloudHost) => Promise<HostAws | null>;
  serverTime: () => Promise<number>;
  /** The server's device rows, for the host's reservation (default: hostReservations asks it). */
  reservations?: Parameters<typeof hostReservations>[0];
}

/** Section headers, which files exist and who pushed them: no key leaves the host. */
export const HOST_AWS_COMMAND = `for f in credentials config; do echo "== $f"; [ -e ~/.aws/$f ] && echo "; exists"; grep -hE '^[[:space:]]*\\[' ~/.aws/$f 2>/dev/null; done; echo "== stamp"; cat ~/.codecast/agent-auth-origin.json 2>/dev/null; true`;

export function parseHostAws(out: string): HostAws {
  const [creds = "", rest = ""] = out.split(/^== credentials$/m).pop()!.split(/^== config$/m);
  const [config = "", stamp = ""] = rest.split(/^== stamp$/m);
  let pushed: string[] = [];
  try {
    const files = JSON.parse(stamp).files;
    pushed = Array.isArray(files) ? files : Object.keys(files ?? {});
  } catch { /* no stamp: no laptop pushed anything here */ }
  const own = ([["~/.aws/credentials", creds], ["~/.aws/config", config]] as const).filter(([p, text]) => /^; exists$/m.test(text) && !pushed.includes(p)).map(([p]) => p);
  return { names: awsProfileNames(config, creds), own };
}

const defaultDeps: HostLoginsDeps = {
  hostAws: async (h) => {
    const [remote] = await reachableRemoteHosts([], undefined, [h]);
    if (!remote) return null;
    try {
      return parseHostAws((await execFileAsync("ssh", [...sshBase(remote), sshDestination(remote), HOST_AWS_COMMAND], { encoding: "utf-8", timeout: 20_000 })).stdout);
    } catch {
      return null;
    }
  },
  serverTime: () => codecastServerTime(convexUrlOf()),
};

/** What pushing `profiles` (null: the whole folder again) does to the host, said before anything is stored. */
export function awsChangeLines(id: string, profiles: string[] | null, onHost: HostAws | null, here: string[]): string[] {
  // The host would refuse the push: say that instead of what a push would do.
  if (onHost?.own.length) return [`${id} would keep its ~/.aws as it is: ${onHost.own.join(" and ")} there ${onHost.own.length > 1 ? "are its own files" : "is its own file"}, never pushed from a laptop, and the two files only change together. Once ${onHost.own.length > 1 ? "they are" : "it is"} moved away on the host, the setting applies.`];
  const seen = onHost?.names ?? here;
  const source = onHost ? "" : ` (${id} did not answer, so this goes by this machine's ~/.aws)`;
  if (!profiles) return [`${id} will get every AWS profile on this machine again: ${here.join(", ")}.`];
  const { loses, defaultReplaced } = awsProfileChange(seen, profiles);
  const lines = [`${id} will hold only ${profiles.join(", ")}${profiles[0] === "default" ? "" : `, with ${profiles[0]} also as default`}.`];
  lines.push(loses.length ? `It loses: ${loses.join(", ")}${source}.` : `It loses no other named profile${source}.`);
  if (defaultReplaced) lines.push(`Its default changes from the keys it has now to ${profiles[0]}'s, so anything there that calls aws without a profile runs as ${profiles[0]}.`);
  return lines;
}

/** What stands on a host that only gets renewals (recordsHost.ts): the setting takes nothing away there. */
export function staysLines(id: string, why: string, onHost: HostAws | null): string[] {
  return [
    `${id} loses nothing by this setting: ${why}. A login turned off here stays there and is no longer renewed.`,
    onHost
      ? `It still holds ${onHost.names.length ? `the AWS profiles ${onHost.names.join(", ")}` : "no AWS profiles"}. While its own AWS profile setting differs from this one, its ~/.aws stays as it is and is not renewed.`
      : `It did not answer, so which AWS profiles it still holds is unknown.`,
  ];
}

interface LoginsOptions { off?: string; only?: string; on?: string; all?: boolean; awsProfile?: string[] | false; yes?: boolean }

async function awsSetting(h: CloudHost, asked: string[] | false, yes: boolean, deps: HostLoginsDeps, why?: string): Promise<AwsProfileSetting | null> {
  const profiles = asked === false ? null : [...new Set(asked.map((n) => n.trim()).filter(Boolean))];
  const here = readLocalAwsProfileNames(laptopHome());
  if (profiles) {
    const read = readHostAwsProfiles(profiles, laptopHome());
    if ("refused" in read) throw new Error(`${read.refused}; nothing changed`);
  } else if (!here.length) {
    throw new Error("this machine has no AWS profiles to give back; run this on the one that has them. Nothing changed");
  }
  const onHost = await deps.hostAws(h);
  for (const l of why ? staysLines(h.id, why, onHost) : awsChangeLines(h.id, profiles, onHost, here)) console.log(l);
  if (!yes) return null;
  // Never behind this machine's own last change: the header counts whole seconds.
  return { profiles, set_at: Math.max(await deps.serverTime(), (h.logins?.aws?.set_at ?? 0) + 1) };
}

export function registerHostLoginsCommand(hosts: Command, deps: HostLoginsDeps = defaultDeps): void {
  hosts
    .command("logins <id>")
    .description("Choose which of this laptop's logins travel to a host; with no option, show the setting (the Claude login always travels)")
    .option("--off <names>", `Every login but these (comma list); ${[...OPT_IN_LOGINS].join(", ")} alone is taken back and the rest of the setting stays`)
    .option("--only <names>", "Only these logins (comma list)")
    .option("--on <names>", "Turn these back on, keeping the rest of the setting")
    .option("--all", "Every login")
    .option("--aws-profile <name>", "Of the aws login, only this profile (repeat for more; the first is also the host's default)", (v: string, prev: string[] | false | undefined) => [...(prev || []), v])
    .option("--no-aws-profile", "Undo --aws-profile: the aws login is every profile again")
    .option("--yes", `Make the --aws-profile change, or turn on ${[...OPT_IN_LOGINS].join(", ")}; without it, only say what that would do`)
    .addHelpText("after", `\nLogins: ${HOST_LOGIN_NAMES.join(", ")}\n${[...OPT_IN_LOGINS].join(", ")} travels only to a host you turn it on for (--on), never to one open to a team. Turning it off, or opening the host to a team later, leaves the copy that is already there. ${OPT_IN_RISK}\nA host added from now on starts with aws, kube, pgpass, netrc and git-credentials off.\n--aws-profile holds against your other machines too, once they run this version: the newest change wins, whichever machine it was made on.`)
    .action(async (id: string, o: LoginsOptions) => {
      try {
        const h = resolveCloudHost(id);
        const [read] = await hostReservations(deps.reservations, Date.now(), [h]);
        const now = read?.host ?? h;
        const { why } = copiesToEntry(now);
        const sayHeldBack = (logins: CloudHost["logins"]) => {
          const wider = o.off === undefined ? [] : HOST_LOGIN_NAMES.filter((n) => hostLoginTravels(logins, n) && !hostLoginTravels(h.logins, n));
          if (wider.length) console.log(`${fmt.warning("Now also sent:")} ${wider.join(", ")} (--off replaces the whole list)`);
          const held = [...OPT_IN_LOGINS].filter((n) => hostLoginTravels(logins, n));
          if (held.length && !takesOptInLogins(now)) console.log(`${held.join(", ")} is not sent to ${h.id}: it is open to other people or kept for its records, or codecast could not confirm that it is neither`);
        };
        let next = hostLoginSetting(h.logins, o);
        const optingIn = [...OPT_IN_LOGINS].filter((n) => hostLoginTravels(next, n) && !hostLoginTravels(h.logins, n));
        if (optingIn.length) console.log(`${fmt.warning("Risk:")} ${OPT_IN_RISK} Once ${optingIn.join(", ")} is copied to ${h.id}, the copy stays there when you turn it off or open the host to a team.`);
        if (o.awsProfile !== undefined) {
          const aws = await awsSetting(h, o.awsProfile, !!o.yes, deps, why);
          if (!aws) { console.log("Nothing changed. Add --yes to do it."); process.exitCode = 1; return; }
          next = { ...(next ?? { off: [] }), aws };
        }
        if (optingIn.length && !o.yes) {
          sayHeldBack(next);
          console.log("Nothing changed. Add --yes to do it.");
          process.exitCode = 1;
          return;
        }
        if (next === h.logins) {
          console.log(`logins to ${h.id}: ${describeHostLogins(h.logins)}`);
          sayHeldBack(next);
          if (why) for (const l of staysLines(h.id, why, await deps.hostAws(h))) console.log(l);
          return;
        }
        // `next` was made from the setting read before the server and the host were asked.
        const saved = patchHost(h.id, (entry) => {
          if (entry.deviceId !== h.deviceId) throw new Error(`${h.id} is another device than when this began; nothing changed, run this again`);
          if (JSON.stringify(entry.logins) !== JSON.stringify(h.logins)) throw new Error(`the logins setting of ${h.id} was changed meanwhile; nothing changed, run this again`);
          return { logins: next };
        });
        if (!saved) throw new Error(`${h.id} was removed meanwhile; nothing changed`);
        if (why) {
          console.log(`${fmt.success(icons.check)} logins to ${h.id}: ${describeHostLogins(next)}`);
          sayHeldBack(next);
          if (o.awsProfile === undefined) for (const l of staysLines(h.id, why, await deps.hostAws(h))) console.log(l);
          return;
        }
        console.log(`${fmt.success(icons.check)} logins to ${h.id}: ${describeHostLogins(next)} (the daemon pushes the new set within a minute while the host is awake)`);
        sayHeldBack(next);
        if (next?.aws?.profiles && !hostLoginTravels(next, "aws")) console.log(`aws is off for ${h.id}, so nothing is sent yet: cast hosts logins ${h.id} --on aws sends those profiles alone`);
      } catch (err) {
        console.error(`${fmt.error(icons.cross)} ${(err as Error).message}`);
        process.exit(1);
      }
    });
  registerHostSignOutCommand(hosts);
}
