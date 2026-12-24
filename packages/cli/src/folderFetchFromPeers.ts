// A session this machine owns whose folder is only on another of the owner's
// machines: ask them for it (folderSync.ts). Moved out of daemon.ts as it was.
import * as fs from "node:fs";
import * as path from "node:path";
import { isHomeDirectoryPath } from "@codecast/shared/contracts";
import type { folderFetchGate } from "./folderFetchGate.js";
import type { SyncService } from "./syncService.js";
import { localTailnetAsync, selfTailnet } from "./cloud/tailnet.js";

export interface FolderFetchDeps {
  svc: SyncService | null;
  folderFetches: Map<string, Promise<string | null>>;
  folderFetchFailures: ReturnType<typeof folderFetchGate>;
  deviceId: () => string;
  log: (message: string) => void;
}

export async function fetchFolderFromPeers(deps: FolderFetchDeps, conversationId: string, recorded: string): Promise<string | null> {
  const { svc, folderFetches, folderFetchFailures, deviceId, log } = deps;
  const home = process.env.HOME || "";
  if (!svc || !path.isAbsolute(recorded) || isHomeDirectoryPath(recorded) || recorded === "/") return null;
  const key = `${conversationId}\0${recorded}`;
  const inFlight = folderFetches.get(key);
  if (inFlight) return inFlight;
  if (folderFetchFailures.blocked(key)) return null;
  const run = (async (): Promise<string | null> => {
    const owner = await svc.getConversationOwner(conversationId).catch(() => null);
    if (owner && owner !== deviceId()) return null;
    const { folderCantTravel, localFolderFor, peerTransferReporter, syncFolderFromPeer } = await import("./folderSync.js");
    const dest = localFolderFor(recorded, home);
    const reporter = () => {
      const startedAt = Date.now();
      return peerTransferReporter((p) => svc.reportPeerTransfer(conversationId, deviceId(), startedAt, p), { log });
    };
    if (fs.existsSync(dest)) {
      if (folderFetchFailures.reason(key)) reporter().report({ phase: "done" });
      folderFetchFailures.clear(key);
      return dest;
    }
    const refused = await folderCantTravel(recorded, home);
    if (refused) {
      folderFetchFailures.fail(key, refused);
      return null;
    }
    log(`[FOLDER] ${recorded} isn't here; asking your other machines for it`);
    const progress = reporter();
    const r = await syncFolderFromPeer(dest, {
      onProgress: progress.report,
      cancelled: progress.cancelled,
      request: (opts) => svc.requestFolderExport(conversationId, deviceId(), recorded, opts),
      outcomes: (ids) => svc.folderExportOutcomes(ids),
      direct: async () => {
        const self = selfTailnet(await localTailnetAsync());
        return self ? { self: { ip: self.ip, name: self.name } } : null;
      },
      onAttempt: (a) => {
        if (!a.device_id) return;
        svc.recordPeerLink({ from_device_id: a.device_id, to_device_id: deviceId(), mode: a.mode, ok: a.ok, reason: a.reason, bytes: a.bytes })
          .catch((e) => log(`[FOLDER] peer link not recorded: ${e instanceof Error ? e.message : String(e)}`));
      },
      download: async (storageId, signal) => {
        const url = await svc.getImageUrl(storageId, conversationId);
        if (!url) return null;
        const timeout = AbortSignal.timeout(5 * 60_000);
        const res = await fetch(url, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
        return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
      },
      discard: (id) => svc.discardFolderBundle(id),
      log,
    }).catch((e) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
    if (!r.ok) {
      const reason = r.reason === "cancelled" ? "you cancelled the transfer" : r.reason;
      progress.report({ phase: "failed", reason });
      folderFetchFailures.fail(key, reason);
      log(`[FOLDER] couldn't fetch ${recorded}: ${reason}`);
      return null;
    }
    progress.report({ phase: "done", from: r.from, mode: r.mode });
    folderFetchFailures.clear(key);
    log(`[FOLDER] ${recorded} arrived from ${r.from} at ${r.path} (${r.files} files)`);
    return r.path;
  })().finally(() => folderFetches.delete(key));
  folderFetches.set(key, run);
  return run;
}
