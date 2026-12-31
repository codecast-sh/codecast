/**
 * `cast hosts sign-out <login>`: a login the person signed out of here on purpose goes from the machines this laptop
 * serves now, not after the 24 hours loginsGone.ts waits. It only writes the answer down; the daemon's next round does
 * the rest, by the receiver's own rules.
 */
import type { Command } from "commander";
import { hostReservations, readHosts, takesOptInLogins, type CloudHost } from "../browser/cloudHost.js";
import { fmt, icons } from "../colors.js";
import { defaultConfigDir } from "../config/configDir.js";
import { AGENT_AUTH_SOURCES, ENV_NAME, hostLoginName, hostLoginTravels, laptopHome, OPT_IN_LOGINS, TOOL_AUTH_SOURCES } from "../remote/agentAuth.js";
import { answerGoneLogins, KEY_STORE, lookAtLogins, readSeenLogins } from "../remote/loginsGone.js";
import { copiesToEntry } from "../remote/recordsHost.js";
import { sessionIdFromEnv } from "../sessionIdentity.js";
import { askYesNo } from "../terminalAsk.js";

export interface SignOutDeps {
  /** A person is at the terminal: not a pipe, and not an agent's session, whose tmux pane is a terminal too. */
  terminal: () => boolean;
  ask: (question: string) => Promise<boolean>;
  reservations?: Parameters<typeof hostReservations>[0];
}

const defaultDeps: SignOutDeps = { terminal: () => !!process.stdin.isTTY && !!process.stdout.isTTY && !sessionIdFromEnv(), ask: askYesNo };

const SOURCES = [...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES];

/** The names (loginsGone.ts) a login the person typed stands for: its files, the key store, or one key of settings.json. */
function namesOf(login: string, known: string[]): string[] {
  const files = SOURCES.filter((s) => hostLoginName(s) === login).map((s) => s.remotePath);
  if (files.length) return files;
  if (login === KEY_STORE) return [KEY_STORE];
  if (known.includes(ENV_NAME + login)) return [ENV_NAME + login];
  throw new Error(`unknown login ${login}; known: ${[...new Set(SOURCES.map(hostLoginName)), KEY_STORE, ...known.filter((n) => n.startsWith(ENV_NAME)).map((n) => n.slice(ENV_NAME.length))].join(", ")}`);
}

export async function signOut(login: string, deps: SignOutDeps): Promise<{ lines: string[]; done: boolean }> {
  const dir = defaultConfigDir();
  const seen = readSeenLogins(dir);
  const names = namesOf(login, Object.keys(seen));
  const here = lookAtLogins(laptopHome(), process.env, dir, names);
  if (names.some((n) => here.get(n))) return { lines: [`${login} is still on this machine. Sign out of it here first. Nothing changed.`], done: false };
  const gone = Object.fromEntries(names.flatMap((n) => (seen[n]?.gone === undefined ? [] : [[n, seen[n]!.gone!]])));
  if (Object.keys(gone).length < names.length) return { lines: [`The codecast daemon on this machine has not noticed yet that ${login} is gone. It looks every minute: try again then. Nothing changed.`], done: false };

  const serves = (await hostReservations(deps.reservations, Date.now(), readHosts())).map((r) => r.host).filter((h) => !SOURCES.some((s) => hostLoginName(s) === login) || hostLoginTravels(h.logins, login));
  const keeps = (h: CloudHost) => copiesToEntry(h).signIns !== "all" || (OPT_IN_LOGINS.has(login) && !takesOptInLogins(h));
  const from = serves.filter((h) => !keeps(h)).map((h) => h.id), stays = serves.filter(keeps).map((h) => h.id);
  const lines = [
    from.length ? `${login} goes from: ${from.join(", ")}. ${login === KEY_STORE ? "The whole key store there goes, keys set on that machine itself too" : "Only the copy this machine sent there"}; a machine that is asleep loses it once it wakes.` : `No machine loses ${login}.`,
    ...(stays.length ? [`It stays on: ${stays.join(", ")} (kept for their records or for CI, shared, or not known to be free).`] : []),
    ...(from.length ? ["It also stays wherever a never-touch list holds it (cast ws hold)."] : []),
  ];
  if (!from.length) return { lines, done: false };
  if (!deps.terminal()) return { lines: [...lines, "Nothing changed: only a person at a terminal can confirm this."], done: false };
  for (const l of lines) console.log(l);
  if (!(await deps.ask(`Remove ${login} there? [y/N] `))) return { lines: ["Nothing changed."], done: false };
  if (!answerGoneLogins(dir, gone, "remove")) return { lines: [`${login} came back meanwhile. Nothing changed.`], done: false };
  return { lines: [`${fmt.success(icons.check)} ${login} goes from there within a minute, while the daemon here runs and the machine is awake.`], done: true };
}

export function registerHostSignOutCommand(hosts: Command, deps: SignOutDeps = defaultDeps): void {
  hosts
    .command("sign-out <login>")
    .description("After signing out of a login here, remove it now from the machines this one sent it to; without this it goes after 24 hours")
    .action(async (login: string) => {
      try {
        const { lines, done } = await signOut(login, deps);
        for (const l of lines) console.log(l);
        if (!done) process.exitCode = 1;
      } catch (err) {
        console.error(`${fmt.error(icons.cross)} ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });
}
