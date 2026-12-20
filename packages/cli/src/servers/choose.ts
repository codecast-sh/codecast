// Which server a `cast` command talks to, decided from its argv, the
// environment, the folder it runs in and the stored servers and rules.
//
// Order: `--server <name-or-url>` (or CODECAST_SERVER), then the server the
// calling session is pinned to (a `cast` run inside a session, named by the
// session variables the hooks already export: a session syncs to one server,
// so what it runs follows it whatever folder it is in), then the folder rule
// for the working directory (longest prefix, rules.ts), else the default
// server. Commands that act on the machine or on a person's sign-in (the
// daemon and its workers, config, auth, `cast server`) always use the default
// server and refuse `--server`, so no credential command quietly runs against
// another server. A rule that cannot be applied (invalid store, a policy that
// sets the server, a server this machine is not signed in to) is an error for
// a folder it covers, never a fall back to the default. A servers.json that
// cannot be read at all hides every rule, so it is an error for every folder
// until it is fixed or `--server default` is given.
//
// Pure: the caller reads the files and hands them in, so each case has a test.

import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { DEFAULT_SERVER, folderIsRuled, matchServerRule } from "./rules.js";
import type { ReadStore } from "./store.js";
import type { SelectedServer } from "./select.js";
import { noSiteMessage, siteOfServer } from "./site.js";

/** Commands that run on the machine or own a sign-in: the default server, whatever folder they run in. */
export const DEFAULT_SERVER_ONLY = new Set([
  "server", "config", "auth", "login", "logout", "mdm", "setup", "uninstall", "update", "daemon", "start", "stop", "restart",
  // The daemon, its watchdog and its workers are the machine itself: a CODECAST_SERVER in their environment must never choose a server for them, or make them exit.
  "_daemon", "_watchdog", "_worker",
  "doctor", "repair", "repair-stuck-syncs", "heal-historical", "gc", "herd", "welcome", "git-credential", "check", "check-watch", "queue", "check-status",
  // Cloud hosts and their devices, the Vault, the folders every machine shares and Messages on this Mac belong to the default server's account.
  "cloud", "hosts", "devices", "vault", "datasync", "remote", "imsg",
]);

export type ChooseInput = {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  cwd: string;
  store: ReadStore;
  defaultUrl: string | undefined;
  /** Whether the organization's policy sets the server (extra servers are off). */
  policyLocked: boolean;
  /** The bearer stored for an extra server, undefined when not signed in or unreadable here. */
  tokenOf: (name: string) => string | undefined;
  /** The server the calling session is pinned to (the ledger's answer for the session this process runs in), undefined outside a session or when it is not pinned. */
  pinned?: string;
};

export type Choice =
  | { kind: "none"; argv: string[] }
  | { kind: "select"; argv: string[]; server: SelectedServer }
  | { kind: "error"; argv: string[]; message: string };

/** `--server` taken out of argv: its value, and argv without it. Stops at `--`, and leaves `cast server ...` alone (its subcommands name a server by URL themselves). */
export function takeServerFlag(argv: readonly string[]): { value?: string; argv: string[]; command?: string } {
  const out = argv.slice(0, 2);
  let value: string | undefined;
  let command: string | undefined;
  let rest = false;
  const tokens = argv.slice(2);
  if (tokens[0] === "--") out.push(tokens.shift()!);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!rest && command === undefined && !t.startsWith("-")) command = t;
    if (t === "--") rest = true;
    if (!rest && command !== "server" && value === undefined && (t === "--server" || t.startsWith("--server="))) {
      if (t === "--server") {
        value = tokens[i + 1] ?? "";
        i++;
      } else {
        value = t.slice("--server=".length);
      }
      continue;
    }
    out.push(t);
  }
  return { value, argv: out, command };
}

const known = (store: ReadStore) => [DEFAULT_SERVER, ...Object.keys(store.servers)].join(", ");

function find(store: ReadStore, defaultUrl: string | undefined, given: string): string | undefined {
  if (given === DEFAULT_SERVER) return DEFAULT_SERVER;
  if (store.servers[given]) return given;
  const origin = originOf(given);
  if (!origin) return undefined;
  if (defaultUrl && originOf(defaultUrl) === origin) return DEFAULT_SERVER;
  return Object.entries(store.servers).find(([, s]) => originOf(s.url) === origin)?.[0];
}

export function chooseServer(input: ChooseInput): Choice {
  const { value, argv, command } = takeServerFlag(input.argv);
  const { store } = input;
  const none: Choice = { kind: "none", argv };
  const fail = (message: string): Choice => ({ kind: "error", argv, message });
  const explicit = value ?? (input.env.CODECAST_SERVER || undefined);
  const hasExtras = Object.keys(store.servers).length > 0 || store.problems.length > 0 || (input.pinned !== undefined && input.pinned !== DEFAULT_SERVER);
  const version = argv.slice(2).some((t) => t === "--version" || t === "-V");
  const help = argv.slice(2).some((t) => t === "--help" || t === "-h") || command === "help";
  const machineWide = command !== undefined && DEFAULT_SERVER_ONLY.has(command);

  if (explicit !== undefined) {
    if (explicit === "") return fail("--server needs a server name or address: cast server ls shows them");
    if (machineWide && value !== undefined) return fail(`cast ${command} acts on this machine and its sign-in, so it always uses the default server and does not take --server. To work with another server use: cast server ls | add | login | rule`);
    if (machineWide || version) return none;
    // The default server is always available, whatever state the stored servers are in.
    if (find(store, input.defaultUrl, explicit) === DEFAULT_SERVER) return none;
    if (store.problems.length > 0 && help) return none;
    if (store.problems.length > 0) return fail(`the server rules cannot be applied (${store.problems[0]}), so --server is not available until they are fixed: cast server ls`);
    if (input.policyLocked && Object.keys(store.servers).length > 0 && help) return none;
    if (input.policyLocked && Object.keys(store.servers).length > 0) return fail("your organization's policy sets the server, so extra servers are off");
    const name = find(store, input.defaultUrl, explicit);
    if (!name && help) return none;
    if (!name) return fail(`unknown server "${explicit}". Known servers: ${known(store)}. Add one with: cast server add <name> <url>`);
    return name === DEFAULT_SERVER ? none : pick(input, store, name, value !== undefined ? "--server" : "CODECAST_SERVER", argv, help);
  }

  if (!hasExtras || machineWide || version) return none;
  const cwd = input.cwd;
  // A session already pinned to the default keeps it, even while the stored servers cannot be applied.
  if (input.pinned === DEFAULT_SERVER) return none;
  if (store.problems.length > 0 && help) return none;
  if (store.unreadable) return fail(`${store.problems[0]}, so which folders belong to which server is unknown and nothing is sent to any server until it is fixed. Fix or remove that file, or pass --server default to use the default server for this command`);
  if (input.pinned && store.problems.length > 0) return fail(`this session syncs to server ${input.pinned}, and the server rules cannot be applied (${store.problems[0]}). Fix them with cast server ls, or pass --server default to use the default server for this command`);
  if (store.problems.length > 0) {
    return folderIsRuled(store.rules, cwd) ? fail(`${cwd} is under a server rule, and the server rules cannot be applied (${store.problems[0]}). Fix them with cast server ls, or pass --server default to use the default server for this command`) : none;
  }
  if (input.policyLocked && help) return none;
  if (input.pinned && input.policyLocked) return fail(`this session syncs to server ${input.pinned}, but your organization's policy sets the server, so extra servers are off. Pass --server default to use the default server for this command`);
  if (input.policyLocked) {
    return folderIsRuled(store.rules, cwd) ? fail(`${cwd} is under a server rule, but your organization's policy sets the server, so extra servers are off. Pass --server default to use the default server for this command`) : none;
  }
  if (input.pinned) return pick(input, store, input.pinned, `the session's server (${input.pinned})`, argv, help);
  const rule = matchServerRule(store.rules, cwd);
  const name = rule?.server ?? DEFAULT_SERVER;
  if (name === DEFAULT_SERVER) return none;
  return pick(input, store, name, `the rule for ${rule!.path_prefix}`, argv, help);
}

/** `help` shows which server a command would use without needing its sign-in: the token is left empty, and the page it prints never reaches the server. */
function pick(input: ChooseInput, store: ReadStore, name: string, via: string, argv: string[], help: boolean): Choice {
  const entry = store.servers[name];
  if (!entry) return { kind: "error", argv, message: `server ${name} (chosen by ${via}) is not stored on this machine, and what syncs to it is never sent to another server. See them with: cast server ls` };
  // Every command derives its HTTP address from the address by replacing ".cloud" with ".site": a server whose site is not what that gives would be sent its token at another address.
  const site = siteOfServer(entry);
  if (!help && (!site || originOf(entry.url.replace(".cloud", ".site")) !== site)) return { kind: "error", argv, message: site ? `server ${name} (chosen by ${via}) has its site at ${site}, which cast commands do not derive from ${entry.url} yet, so they cannot run against it. Its sessions still sync through the daemon` : noSiteMessage(name, entry.url) };
  const token = entry ? (input.tokenOf(name) ?? (help ? "" : undefined)) : undefined;
  if (!entry || token === undefined) return { kind: "error", argv, message: `this machine is not signed in to server ${name} (chosen by ${via}). Run: cast server login ${name}` };
  return { kind: "select", argv, server: { name, url: entry.url, token, userId: entry.user_id, teamId: entry.team_id, webUrl: entry.web_url, via } };
}
