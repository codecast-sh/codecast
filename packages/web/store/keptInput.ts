// What a person typed and had not yet seen arrive, kept on disk past the end of
// a sign-in they did not end themselves (a password reset, a session removed
// elsewhere). Everything else of the account leaves the disk with the sign-in,
// as on a sign-out (idbCache purgeLocalCache); this stays, in one row filed
// under the account it belongs to:
//   • drafts, the pictures in them, and notes on quotes;
//   • sessions typed into but not started, which exist on this device alone and
//     are where their draft is found again (a draft card in the inbox);
//   • the dispatch outbox: sends and other writes the server never took;
//   • pictures whose upload had not finished, as bytes, for their address
//     dies with the page.
// Messages painted as sent are not in it: they already have rows of their own
// under the account (pendingInput:v1:<account>:), and stay the same way.
//
// Only the same account ever gets it back (restoreKeptInput, on the first read
// after it signs in). Another account signing in here deletes it unread, and
// so does a sign-out the person asked for.
import type Dexie from "dexie";
import { OUTBOX_STAMP_KEY } from "@platform/engine";
import type { OutboxEntry } from "./idbCache";
import { draftContent } from "../lib/draftContent";
import { isConvexId } from "../lib/entityLinks";
import { adoptKeptPicture } from "../lib/pendingUploads";

export const PENDING_INPUT_PREFIX = "pendingInput:v1:";
export const KEPT_INPUT_PREFIX = "keptInput:v1:";
const keptKey = (principal: string) => `${KEPT_INPUT_PREFIX}${principal}`;

/** Meta blobs that hold typed text, each a map by conversation. */
const TYPED_KEYS = ["drafts", "reviewComments"] as const;
type TypedKey = (typeof TYPED_KEYS)[number];
type TypedMaps = Partial<Record<TypedKey, Record<string, any>>>;

export type KeptPicture = { previewUrl: string; type: string; name: string; bytes: ArrayBuffer };
export type KeptChatSend = { clientId: string; channelId: string; content: string; opts: Record<string, any> };
/** What a window holds in memory as its sign-in ends. */
/** One draft, or one conversation's notes, as a window last left it. A null value is a clear, or a send. */
export type TypedEdit = { key: TypedKey; id: string; at: number; value: any };
export type TypedInput = { edits?: TypedEdit[]; unstarted?: any[]; pictures?: KeptPicture[]; chatSends?: KeptChatSend[] };
type KeptInput = Omit<TypedInput, "edits"> & TypedMaps & { outbox: OutboxEntry[]; editedAt?: Partial<Record<TypedKey, Record<string, number>>> };

type KeptDb = Dexie & {
  meta: Dexie.Table<{ key: string; value: any }, string>;
  dispatchOutbox: Dexie.Table<OutboxEntry, string>;
  dispatchOutboxStamp: Dexie.Table<{ key: string; ts: number }, string>;
};

/** Every row filed under `principal`, or, with nobody signed in, under anyone. */
export function countFiledInput(db: KeptDb, principal: string | null): Promise<number> {
  return Promise.all([
    db.meta.where("key").startsWith(principal === null ? PENDING_INPUT_PREFIX : `${PENDING_INPUT_PREFIX}${principal}:`).count(),
    principal === null ? db.meta.where("key").startsWith(KEPT_INPUT_PREFIX).count() : db.meta.where("key").equals(keptKey(principal)).count(),
  ]).then(([pending, kept]) => pending + kept);
}

const byId = <T extends { id: string }>(rows: T[]) => [...new Map(rows.map((row) => [row.id, row])).values()];

/** Lays a window's edits over what is filed. The windows of a browser get here in any order, each with its own copy of
 *  the same draft, so the later edit wins, and a clear is remembered against an older copy still to come. */
function layEdits(kept: KeptInput, edits: TypedEdit[]) {
  for (const { key, id, at, value } of edits) {
    const times = ((kept.editedAt ??= {})[key] ??= {});
    if (at <= (times[id] ?? 0)) continue;
    times[id] = at;
    const map = (kept[key] ??= {});
    if (value === null) delete map[id];
    else map[id] = value;
  }
}

/** The sessions the server never had, of these rows. */
export const unstartedOf = (rows: any[]) => rows.filter((row) => row?._id && !isConvexId(row._id));
/** Those that hold a draft or a message. A draft's wears the mark that shows it in the inbox (InboxSession._hasDraft). */
function typedInto(rows: any[], drafts: Record<string, any> | undefined, sending: Set<string>): any[] {
  return [...new Map(rows.map((row) => [row._id, row])).values()].flatMap((row) =>
    draftContent(drafts?.[row._id]) ? [{ ...row, _hasDraft: true, updated_at: Date.now() }] : sending.has(row._id) ? [row] : []);
}

/**
 * Empties the cache except for what `principal` typed. `ownsDisk` says the
 * unfiled rows are theirs too: with it their drafts and outbox are filed here,
 * and without it (another account's cache) only what was already filed stays.
 *
 * One transaction, not a deleted database: every window of the browser does
 * this at the same moment, and one that read between another's delete and its
 * write would write back nothing.
 */
export async function purgeKeepingInput(db: KeptDb, principal: string, opts: {
  typed: TypedInput | null;
  ownsDisk: (evidence: { stamp: any; user: any }) => boolean;
  stamp: { key: string; value: unknown };
}): Promise<void> {
  await db.transaction("rw", db.tables, async () => {
    const [pending, prior, stamp, user] = await Promise.all([
      db.meta.where("key").startsWith(`${PENDING_INPUT_PREFIX}${principal}:`).toArray(),
      db.meta.get(keptKey(principal)),
      db.meta.get(opts.stamp.key),
      db.meta.get("currentUser"),
    ]);
    const kept: KeptInput = { outbox: [], ...(prior?.value as KeptInput | undefined) };
    const typed = { ...opts.typed };
    if (opts.ownsDisk({ stamp: stamp?.value, user: user?.value })) {
      kept.outbox = byId([...kept.outbox, ...(await db.dispatchOutbox.toArray())]);
      kept.unstarted = [...(kept.unstarted ?? []), ...unstartedOf(await db.table("sessions").toArray())];
      // The disk lags the windows, so a dated edit already filed stands over it.
      for (const key of TYPED_KEYS) {
        for (const [id, value] of Object.entries((await db.meta.get(key))?.value ?? {})) {
          if (kept.editedAt?.[key]?.[id] === undefined) (kept[key] ??= {})[id] = value;
        }
      }
    }
    layEdits(kept, typed.edits ?? []);
    kept.unstarted = typedInto(
      [...(kept.unstarted ?? []), ...(typed.unstarted ?? [])], kept.drafts, new Set(pending.map((row) => row.value?.conversationId)));
    kept.pictures = [...(kept.pictures ?? []), ...(typed.pictures ?? [])];
    // Every window paints the same line, so it is filed once, under the id the server knows it by.
    kept.chatSends = [...new Map([...(kept.chatSends ?? []), ...(typed.chatSends ?? [])].map((send) => [send.clientId, send])).values()];
    await Promise.all(db.tables.map((table) => table.clear()));
    if (pending.length) await db.meta.bulkPut(pending);
    const holds = kept.outbox.length || kept.unstarted.length || kept.pictures.length || kept.chatSends.length || TYPED_KEYS.some((key) => Object.keys(kept[key] ?? {}).length || Object.keys(kept.editedAt?.[key] ?? {}).length);
    if (holds) await db.meta.put({ key: keptKey(principal), value: kept });
    await db.meta.put(opts.stamp);
  });
}

/** Puts `principal`'s kept input back where the store reads it. True when there was any. */
export async function restoreKeptInput(db: KeptDb, principal: string, stamp: { key: string; value: unknown }): Promise<boolean> {
  const kept = await db.transaction("rw", [db.meta, db.table("sessions"), db.dispatchOutbox, db.dispatchOutboxStamp], async () => {
    const row = await db.meta.get(keptKey(principal));
    if (!row) return null;
    const kept = row.value as KeptInput;
    // The window that takes the row takes the pictures: a new address each, uploading again once it is signed in.
    const moved = new Map((kept.pictures ?? []).map((picture) => [picture.previewUrl, adoptKeptPicture(picture)]));
    const at = <T extends Record<string, any>>(image: T, field: "previewUrl" | "preview_url"): T =>
      moved.has(image?.[field]) ? { ...image, [field]: moved.get(image[field]) } : image;
    for (const key of TYPED_KEYS) {
      const maps = kept[key];
      if (!maps) continue;
      const value: Record<string, any> = {};
      for (const [id, entry] of Object.entries(maps)) {
        value[id] = Array.isArray(entry?.draft_image_storage_ids)
          ? { ...entry, draft_image_storage_ids: entry.draft_image_storage_ids.map((image: any) => at(image, "previewUrl")) }
          : entry;
      }
      await db.meta.put({ key, value: { ...value, ...(await db.meta.get(key))?.value } });
    }
    if (moved.size) {
      await db.meta.where("key").startsWith(`${PENDING_INPUT_PREFIX}${principal}:`).modify((pending: any) => {
        const message = pending.value?.message;
        if (Array.isArray(message?.images)) message.images = message.images.map((image: any) => at(image, "preview_url"));
      });
    }
    if (kept.unstarted?.length) await db.table("sessions").bulkPut(kept.unstarted);
    const there = new Set(await db.dispatchOutbox.toCollection().primaryKeys());
    const back = kept.outbox.filter((entry) => !there.has(entry.id));
    if (back.length) {
      await db.dispatchOutbox.bulkPut(back);
      const high = Math.max((await db.dispatchOutboxStamp.get(OUTBOX_STAMP_KEY))?.ts ?? 0, ...back.map((entry) => entry.ts));
      await db.dispatchOutboxStamp.put({ key: OUTBOX_STAMP_KEY, ts: high });
    }
    restoredChatSends ??= [];
    for (const send of kept.chatSends ?? []) {
      restoredChatSends.push({ ...send, opts: { ...send.opts, attachments: send.opts.attachments?.map((image: any) => at(image, "preview_url")) } });
    }
    await db.meta.delete(row.key);
    await db.meta.put(stamp);
    return kept;
  });
  return kept !== null;
}

let restoredChatSends: KeptChatSend[] | null = null;
/** After a restore, once: the chat lines that were waiting on a picture, to send again. Null when nothing was restored. */
export function takeRestoredChatSends(): KeptChatSend[] | null {
  const sends = restoredChatSends;
  restoredChatSends = null;
  return sends;
}
