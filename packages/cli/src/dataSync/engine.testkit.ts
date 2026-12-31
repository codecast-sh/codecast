import { createHash } from "node:crypto";
import type { CommitChange, DataSyncApi, RemoteRow } from "./engine.js";

export const FOLDER = ".local/share/tool/freezes";
export const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** The index in memory, holding what convex/dataSync.ts holds: one row per file, a seq per change, bytes by storage id. */
export function fakeServer() {
  const rows = new Map<string, RemoteRow>();
  const blobs = new Map<string, Buffer>();
  let seq = 0;
  let ids = 0;
  const forDevice = (device: string): DataSyncApi => ({
    async declareFolders() {},
    async folders() { return [{ path: FOLDER, declared_by: "tool", bytes: 0, files: 0 }]; },
    async changes(since) {
      const all = [...rows.values()].filter((r) => r.seq > since).sort((a, b) => a.seq - b.seq);
      return { rows: all.slice(0, 2).map((r) => structuredClone(r)), more: all.length > 2 };
    },
    async knownContents(shas) { return shas.filter((s) => [...rows.values()].some((r) => r.sha256 === s && r.url)); },
    async upload(bytes) { const id = `s${++ids}`; blobs.set(id, Buffer.from(bytes)); return id; },
    async commit(changes: CommitChange[]) {
      const seqs = changes.map((c) => {
        const blob = c.deleted ? null : c.storage_id ?? [...rows.values()].find((r) => r.sha256 === c.sha256 && r.url)?.url;
        if (!c.deleted && !blob) throw new Error("no content");
        if (c.storage_id && sha(blobs.get(c.storage_id)!) !== c.sha256) throw new Error("mismatch");
        rows.set(`${c.folder}/${c.rel}`, { folder: c.folder, rel: c.rel, sha256: c.sha256, size: c.size, mtime: c.mtime, deleted: c.deleted, seq: ++seq, device_id: device, url: blob ?? null });
        return seq;
      });
      return { seqs };
    },
    async download(url) { return blobs.get(url)!; },
  });
  return { forDevice, rows };
}
