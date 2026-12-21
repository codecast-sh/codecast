// Where an OpenCode profile lives and the environment OpenCode runs under in it.
// A profile is <codecast config dir>/opencode-profiles/<id>/, an XDG tree:
// data/opencode, config/opencode and state/opencode. Every command that runs
// OpenCode for a profile (`cast opencode profile add` today, a session launch
// later) builds its environment here, so a profile never meets the machine's own
// OpenCode login, config, cloud credential files or provider keys.
// Nothing in this file starts a process.

import * as path from "path";
import { isOpencodeProfileId } from "@codecast/shared/contracts/opencodeProfile";
import { defaultConfigDir } from "./config/configDir.js";

/** Where the profiles live: the one place a profile is looked for. */
export const opencodeProfilesRoot = (): string => path.join(defaultConfigDir(), "opencode-profiles");

export type OpencodeProfileDirs = {
  /** The profile's own directory. */
  dir: string;
  /** XDG_DATA_HOME for the profile: OpenCode's data (logins, sessions) is in data/opencode. */
  data: string;
  /** XDG_CONFIG_HOME for the profile: its config is in config/opencode. */
  config: string;
  /** XDG_STATE_HOME for the profile: its service registration is in state/opencode. */
  state: string;
};

/** The directories of a profile. Throws on an id the contract rejects, so no caller joins a path from one. */
export function opencodeProfileDirs(id: string): OpencodeProfileDirs {
  if (!isOpencodeProfileId(id)) throw new Error(`"${id}" is not a valid OpenCode profile id`);
  const dir = path.join(opencodeProfilesRoot(), id);
  return { dir, data: path.join(dir, "data"), config: path.join(dir, "config"), state: path.join(dir, "state") };
}

/** The only names a profile inherits from the machine's environment. An allowlist, because OpenCode reads far more
 *  credential names than any list can follow (AWS_BEARER_TOKEN_BEDROCK, COPILOT_GITHUB_TOKEN, AZURE_API_KEY, every
 *  provider on models.dev, OPENCODE_* flags, config and server names), and a denylist goes stale each time one is
 *  added. Only what a program needs to run and reach the network is on it. */
const KEPT_NAMES: ReadonlySet<string> = new Set([
  // Who and where.
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "LANG", "TZ",
  // Temp dirs, and the two XDG roots that hold no login or config.
  "TMPDIR", "TMP", "TEMP", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME",
  // What OpenCode's editor key and the zsh its shell tool starts read. They name a program or a folder, never a login.
  "EDITOR", "VISUAL", "ZDOTDIR",
  // The network the machine reaches out through.
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "SSH_AUTH_SOCK",
  // A desktop to open the login page in. DBUS_SESSION_BUS_ADDRESS stays out, so the session bus is not handed over by name.
  "DISPLAY", "WAYLAND_DISPLAY", "BROWSER",
  // What a Windows process needs to start, and what the shells and toolchains OpenCode's shell tool runs look for
  // (Git for Windows builds its HOME from HOMEDRIVE and HOMEPATH, PowerShell and cmd read WINDIR, installers and
  // compilers find their tools under the ProgramFiles and ProgramData names). None of them holds a login.
  "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ComSpec", "PATHEXT",
  "WINDIR", "SystemDrive", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH", "COMPUTERNAME", "ALLUSERSPROFILE", "PUBLIC",
  "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432",
  "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "PSModulePath",
]);
/** Locale settings (LC_ALL, LC_CTYPE, ...). */
const KEPT_PREFIX = "LC_";

/** Windows names are not case sensitive: compare them upper-cased there. */
const canon = (name: string): string => (process.platform === "win32" ? name.toUpperCase() : name);

/** Every name the profile environment keeps, and the prefix of the locale names it keeps besides. A launch inside a
 *  shell (opencodeProfileLaunch.ts) drops the names the shell holds that are not these. */
export const opencodeProfileKeptNames = (): { names: string[]; prefix: string } => ({ names: [...KEPT_NAMES], prefix: KEPT_PREFIX });

/** True for a name the profile environment keeps. */
export function opencodeProfileKeeps(name: string): boolean {
  const key = canon(name);
  if (key.startsWith(KEPT_PREFIX)) return true;
  if (process.platform !== "win32") return KEPT_NAMES.has(key);
  for (const kept of KEPT_NAMES) if (kept.toUpperCase() === key) return true;
  return false;
}

/** `base` for running OpenCode in a profile: only the names in KEPT_NAMES (and LC_*), with the three XDG roots moved
 *  into the profile and the AWS and gcloud credential files pointed into it. HOME stays, so OpenCode's own reads of
 *  `~/.aws` and `~/.config/gcloud` would find the machine's credentials: those pointers, set to files that need not
 *  exist, send them to the profile instead. XDG_CACHE_HOME is kept, so the model catalog cache is shared.
 *  A new object: `base` is never changed. */
export function opencodeProfileEnv(id: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { dir, data, config, state } = opencodeProfileDirs(id);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) if (value !== undefined && opencodeProfileKeeps(name)) env[name] = value;
  env.XDG_DATA_HOME = data;
  env.XDG_CONFIG_HOME = config;
  env.XDG_STATE_HOME = state;
  env.AWS_CONFIG_FILE = path.join(dir, "aws", "config");
  env.AWS_SHARED_CREDENTIALS_FILE = path.join(dir, "aws", "credentials");
  env.CLOUDSDK_CONFIG = path.join(dir, "gcloud");
  return env;
}
