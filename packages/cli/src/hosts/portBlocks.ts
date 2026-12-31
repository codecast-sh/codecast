/**
 * A shared machine's port blocks (portBlock.ts), set by its admin's own
 * daemon: once per process, so a box shared before the blocks existed, and a
 * member who became one without a join, get theirs with nobody at a terminal.
 * The admin is the box's only sudoer; every other daemon does nothing here.
 */
import { promisify } from "node:util";
import type { TeamHostMarker } from "@codecast/shared/contracts/teamHosts";
import { execFile } from "../proc.js";
import { osUserName } from "../agentEnv.js";
import { PORT_BLOCK_EVERYONE, portBlocksOff, portBlocksStep } from "../portBlock.js";
import { readTeamHostMarker } from "./teamMarker.js";

const execFileAsync = promisify(execFile);
const RETRY_MS = 60 * 60_000;

export type PortBlocksDeps = {
  marker: TeamHostMarker | null;
  user: string;
  run: (script: string) => Promise<string>;
};

/** Set the blocks when this user is a shared machine's admin: false when it is not theirs to do. Throws when they are not in force. */
export async function applyPortBlocks(deps: PortBlocksDeps): Promise<boolean> {
  if (!deps.marker?.admin || deps.marker.admin !== deps.user) return false;
  const off = portBlocksOff(await deps.run(`set -euo pipefail\nsudo -n true\n${portBlocksStep(PORT_BLOCK_EVERYONE)}`));
  if (off) throw new Error(off);
  return true;
}

let done = false;
let running = false;
let lastTryAt = -Infinity;

/** The daemon's entry, called after every heartbeat. Never throws and never blocks the beat. */
export function ensurePortBlocks(log: (m: string) => void, now = Date.now()): void {
  if (process.platform !== "linux" || done || running || now - lastTryAt < RETRY_MS) return;
  const marker = readTeamHostMarker();
  if (!marker) return;
  running = true;
  lastTryAt = now;
  void applyPortBlocks({
    marker,
    user: osUserName(),
    run: async (script) => (await execFileAsync("bash", ["-c", script], { encoding: "utf-8", timeout: 300_000, maxBuffer: 4 * 1024 * 1024 })).stdout,
  })
    .then((set) => { done = true; if (set) log("[PORT-BLOCKS] each user of this machine has their own local ports"); })
    .catch((err) => log(`[PORT-BLOCKS] not set, trying again in an hour: ${String(err).slice(0, 300)}`))
    .finally(() => { running = false; });
}
