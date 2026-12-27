// Which agent CLIs this machine has, for its heartbeat (devices.agent_clis):
// the app's pickers leave out an agent the machine cannot run. A session handed
// to Antigravity on a Mac without `agy` never came up, and nothing had said so
// beforehand (jx7c1d9, 2026-12-27).
//
// An agent counts as missing only when its binary is on neither the agent PATH
// nor the person's login shell, where nvm, volta and shell aliases resolve. When
// the shell cannot answer, nothing is reported: a list that leaves out an agent
// the machine has would hide it from the person.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { whichBin } from "./proc.js";

const execFileAsync = promisify(execFile);
const REFRESH_MS = 30 * 60_000;

type Agent = { id: string; binary: string };
const AGENTS: Agent[] = Object.entries(LOCAL_AGENT_CLIENTS).map(([id, c]) => ({ id, binary: c.binary }));

/** The binaries among `names` the login shell resolves, or null when it did not answer. */
export async function inLoginShell(names: string[], shell = process.env.SHELL || "/bin/zsh", pathEnv = agentSpawnPath(), timeoutMs = 8_000): Promise<Set<string> | null> {
  try {
    const script = `${names.map((n) => `command -v ${n} >/dev/null 2>&1 && echo __cc_has__${n}`).join("; ")}; echo __cc_done__`;
    const { stdout } = await execFileAsync(shell, ["-lic", script], { encoding: "utf-8", timeout: timeoutMs, env: { ...process.env, PATH: pathEnv } });
    if (!stdout.includes("__cc_done__")) return null;
    return new Set(names.filter((n) => stdout.split(/\r?\n/).some((line) => line.trim() === `__cc_has__${n}`)));
  } catch {
    return null;
  }
}

/** The ids of the agents this machine has, or null when that cannot be told. */
export async function readInstalledAgents(
  agents: Agent[] = AGENTS,
  onPath: (binary: string) => boolean = (binary) => !!whichBin(binary, agentSpawnPath()),
  inShell: (binaries: string[]) => Promise<Set<string> | null> = (binaries) => inLoginShell(binaries),
): Promise<string[] | null> {
  const has = new Set(agents.filter((a) => onPath(a.binary)).map((a) => a.id));
  const rest = agents.filter((a) => !has.has(a.id));
  if (rest.length) {
    const found = await inShell(rest.map((a) => a.binary));
    if (!found) return null;
    for (const a of rest) if (found.has(a.binary)) has.add(a.id);
  }
  return [...has].sort();
}

let known: string[] | null = null;
let readAt = 0;
let reading = false;

/** The heartbeat field. It never waits: the first beat starts the read and a later one carries it. */
export function installedAgentsField(now = Date.now(), read: () => Promise<string[] | null> = readInstalledAgents): { agent_clis?: string[] } {
  if (!reading && (readAt === 0 || now - readAt >= REFRESH_MS)) {
    reading = true;
    readAt = now;
    void read().then((ids) => { known = ids; }, () => {}).finally(() => { reading = false; });
  }
  return known ? { agent_clis: known } : {};
}
