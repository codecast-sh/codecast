// Asking another of the person's machines for its folders, through the backend (the `browse_folders` daemon command,
// shared/contracts/browseFolders.ts). fsBrowse.ts uses it when the machine a session is routed at is not the one on the
// loopback, or no loopback daemon answers.
//
// What this costs: the path or text typed and the folder names answered pass through the backend for up to a minute,
// where the loopback keeps them on the machine. The daemon answers with directory names only and the row is blanked a
// minute after it was asked.
//
// Everything here ends in "no answer" and never throws: an offline machine, an old daemon ("Unknown command"), an old
// backend without the mutation and a machine that does not answer in time all read the same to the picker, which says
// it cannot list folders on that machine.

import type { ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { BROWSE_WAIT_MS, type BrowseFoldersArgs } from "@codecast/shared/contracts/browseFolders";

const POLL_MS = 300;
// A daemon that said "Unknown command" is not asked again for this long: it will not learn the command until it updates.
const OLD_DAEMON_TTL_MS = 10 * 60_000;

const oldDaemonUntil = new Map<string, number>();

/** Whether the machine's daemon already answered "Unknown command" for this command. */
export function knownOldDaemon(deviceId: string, now = Date.now()): boolean {
  return (oldDaemonUntil.get(deviceId) ?? 0) > now;
}

/** Forget what was learned about machines (tests). */
export function resetRemoteFolders(): void {
  oldDaemonUntil.clear();
}

/** `raw`: the machine's JSON answer. `none`: no answer to show (the reason is not told to the person). `answeredError`: it answered, but with a refusal of this request, not of the command. */
export type RemoteAnswer = { kind: "answer"; raw: string } | { kind: "none" } | { kind: "answeredError" };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Send one listing request to `deviceId` and wait for its answer, a few seconds at most. `wanted` says whether anyone still
 * wants the answer: once it turns false the wait stops (a newer text took over), so a picker has one request in flight.
 */
export async function askMachine(
  convex: ConvexReactClient,
  deviceId: string,
  request: BrowseFoldersArgs,
  wanted: () => boolean,
  waitMs = BROWSE_WAIT_MS,
): Promise<RemoteAnswer> {
  if (knownOldDaemon(deviceId) || !wanted()) return { kind: "none" };
  let commandId: string;
  try {
    const sent = await convex.mutation(api.users.requestBrowseFolders, {
      device_id: deviceId,
      op: request.op,
      ...(request.op === "dirs" ? { folder: request.folder, ...(request.hidden ? { hidden: true } : {}) } : { q: request.q }),
    });
    commandId = sent.command_id;
  } catch {
    // Not the person's machine, offline, signed out, or a backend that predates the command.
    return { kind: "none" };
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    if (!wanted()) break;
    let row: Awaited<ReturnType<typeof convex.query<typeof api.users.getCommandResult>>> | null = null;
    try {
      row = await convex.query(api.users.getCommandResult, { command_id: commandId as any });
    } catch {
      return { kind: "none" };
    }
    if (!row?.executed_at) continue;
    if (row.error) {
      if (/^Unknown command/i.test(row.error)) {
        oldDaemonUntil.set(deviceId, Date.now() + OLD_DAEMON_TTL_MS);
        return { kind: "none" };
      }
      // A refusal of this request (a path that is not absolute). Anything the daemon could not do at all reads as no answer.
      return /absolute|needs op/.test(row.error) ? { kind: "answeredError" } : { kind: "none" };
    }
    return row.result ? { kind: "answer", raw: row.result } : { kind: "none" };
  }
  return { kind: "none" };
}
