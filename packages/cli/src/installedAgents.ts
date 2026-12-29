// Which agent CLIs this machine has, for its heartbeat (devices.agent_clis):
// the app's pickers leave out an agent the machine cannot run. A session handed
// to Antigravity on a Mac without `agy` never came up, and nothing had said so
// beforehand (jx7c1d9, 2026-12-27).
//
// It only looks for files: on the agent PATH and on the login shell's PATH that
// `cast start` recorded (loginShellPath.ts). It starts no shell, since a beat
// runs on every machine, and a person's start files are not its to run. Where no
// login PATH was recorded, an agent it does not find may still be installed (nvm,
// volta), so nothing is reported: a list that leaves out an agent the machine has
// would hide it from the person.
import * as fs from "node:fs";
import * as path from "node:path";
import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { defaultConfigDir } from "./config/configDir.js";
import { LOGIN_PATH_FILENAME } from "./loginShellPath.js";
import { whichBin } from "./proc.js";

const REFRESH_MS = 5 * 60_000;

type Agent = { id: string; binary: string };
const AGENTS: Agent[] = Object.entries(LOCAL_AGENT_CLIENTS).map(([id, c]) => ({ id, binary: c.binary }));

/** The login shell's PATH as `cast start` recorded it, or null. */
function recordedLoginPath(dir = defaultConfigDir()): string | null {
  try { return fs.readFileSync(path.join(dir, LOGIN_PATH_FILENAME), "utf8").split("\n")[0].trim() || null; } catch { return null; }
}

/** The ids of the agents this machine has, or null when that cannot be told. */
export function readInstalledAgents(
  agents: Agent[] = AGENTS,
  loginPath: string | null = recordedLoginPath(),
  find: (binary: string, pathEnv: string) => unknown = whichBin,
): string[] | null {
  const pathEnv = agentSpawnPath(loginPath ?? undefined);
  const has = agents.filter((a) => find(a.binary, pathEnv)).map((a) => a.id);
  return loginPath || has.length === agents.length ? has.sort() : null;
}

let known: string[] | null = null;
let readAt = 0;

/** The heartbeat field, read again every five minutes: a start is refused on
 *  it, so an agent just installed has to show soon. It costs file lookups only. */
export function installedAgentsField(now = Date.now(), read: () => string[] | null = () => readInstalledAgents()): { agent_clis?: string[] } {
  if (readAt === 0 || now - readAt >= REFRESH_MS) {
    readAt = now;
    try { known = read(); } catch {}
  }
  return known ? { agent_clis: known } : {};
}
