// Normalizes remote addresses stored before the write boundary did
// (ct-114576, lib/remoteAddressDb.ts): conversations.git_remote_url and a
// pending folder move's two addresses, repo_sources.remote_url, and the copies
// of those fields the sync log still carries as cargo (sync_actions.patch,
// sync_outbox.cargo.patch) for clients replaying an older range.
//
// Dry by default: a dry run counts what it would change. Each page returns the
// running totals: rows that held userinfo, the distinct owners and hosts
// they belong to (counts only, never the addresses). `auto` drains every table
// in turn, carrying the totals, and logs them on each page; the last page logs
// `done: true`. A second run finds nothing, since a stripped address is left
// as it is.
//   packages/convex/run.sh remoteAddressBackfill:run '{"auto":true}'
//   packages/convex/run.sh remoteAddressBackfill:run '{"dryRun":false,"auto":true}'
import { v } from "convex/values";
import { normalizeRemoteAddress, withNormalizedRemotes } from "@codecast/shared/contracts/remoteUrl";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";

export const BACKFILL_TABLES = ["repo_sources", "conversations", "sync_actions", "sync_outbox"] as const;
export type BackfillTable = (typeof BACKFILL_TABLES)[number];

const PAGE_SIZE: Record<BackfillTable, number> = { repo_sources: 200, conversations: 50, sync_actions: 500, sync_outbox: 500 };

export type Totals = { scanned: number; rows: number; owners: string[]; hosts: string[] };

function hostOf(url: string): string | null {
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*@)?([^/?#:]+)/i.exec(url);
  return m ? m[1].toLowerCase() : null;
}

/** The fields of a row (or cargo patch) that change, or null when every address is already clean. */
function cleanedFields(table: BackfillTable, row: any): { patch: Record<string, unknown>; dirty: string[] } | null {
  if (table === "sync_actions") {
    if (!row.patch || typeof row.patch !== "object") return null;
    const clean = withNormalizedRemotes(row.patch);
    return clean === row.patch ? null : { patch: { patch: clean }, dirty: dirtyAddresses(row.patch) };
  }
  if (table === "sync_outbox") {
    const cargoPatch = row.cargo?.patch;
    if (!cargoPatch || typeof cargoPatch !== "object") return null;
    const clean = withNormalizedRemotes(cargoPatch);
    return clean === cargoPatch ? null : { patch: { cargo: { ...row.cargo, patch: clean } }, dirty: dirtyAddresses(cargoPatch) };
  }
  const clean = withNormalizedRemotes(row);
  if (clean === row) return null;
  const patch: Record<string, unknown> = {};
  for (const key of ["git_remote_url", "remote_url", "folder_move"]) if (clean[key] !== row[key]) patch[key] = clean[key];
  return { patch, dirty: dirtyAddresses(row) };
}

function dirtyAddresses(value: any): string[] {
  const out: string[] = [];
  for (const source of [value, value?.folder_move]) {
    if (!source || typeof source !== "object") continue;
    for (const key of ["git_remote_url", "remote_url", "from_git_remote_url", "to_git_remote_url"]) {
      const url = source[key];
      if (typeof url === "string" && normalizeRemoteAddress(url) !== url) out.push(url);
    }
  }
  return out;
}

function ownerOf(table: BackfillTable, row: any): string | null {
  if (table === "sync_actions") return row.access_owner ?? null;
  if (table === "sync_outbox") return row.access?.access_owner ?? null;
  return row.user_id ? String(row.user_id) : null;
}

export async function backfillPage(
  ctx: { db: any },
  args: { table: BackfillTable; dryRun: boolean; cursor: string | null; numItems: number; totals: Totals },
): Promise<{ table: BackfillTable; dryRun: boolean; done: boolean; cursor: string; page: { scanned: number; rows: number }; totals: Totals }> {
  const page = await ctx.db.query(args.table).paginate({ cursor: args.cursor, numItems: args.numItems });
  const owners = new Set(args.totals.owners);
  const hosts = new Set(args.totals.hosts);
  let rows = 0;
  for (const row of page.page) {
    const cleaned = cleanedFields(args.table, row);
    if (!cleaned) continue;
    rows++;
    const owner = ownerOf(args.table, row);
    if (owner) owners.add(owner);
    for (const url of cleaned.dirty) {
      const host = hostOf(url);
      if (host) hosts.add(host);
    }
    if (!args.dryRun) await ctx.db.patch(row._id, cleaned.patch);
  }
  const totals: Totals = {
    scanned: args.totals.scanned + page.page.length,
    rows: args.totals.rows + rows,
    owners: [...owners],
    hosts: [...hosts],
  };
  return { table: args.table, dryRun: args.dryRun, done: page.isDone, cursor: page.continueCursor, page: { scanned: page.page.length, rows }, totals };
}

const tableValidator = v.union(...BACKFILL_TABLES.map((t) => v.literal(t)));
const totalsValidator = v.object({ scanned: v.number(), rows: v.number(), owners: v.array(v.string()), hosts: v.array(v.string()) });

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
    table: v.optional(tableValidator),
    cursor: v.optional(v.string()),
    numItems: v.optional(v.number()),
    auto: v.optional(v.boolean()),
    // Carried between auto pages; per table, reset when the next table starts.
    totals: v.optional(totalsValidator),
    // Per table totals of the tables already finished in this auto run.
    finished: v.optional(v.array(v.object({ table: tableValidator, rows: v.number(), scanned: v.number(), owners: v.number(), hosts: v.number() }))),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const table = args.table ?? BACKFILL_TABLES[0];
    const numItems = args.numItems ?? PAGE_SIZE[table];
    const totals = args.totals ?? { scanned: 0, rows: 0, owners: [], hosts: [] };
    const result = await backfillPage(ctx, { table, dryRun, cursor: args.cursor ?? null, numItems, totals });
    let finished = args.finished ?? [];
    if (result.done) {
      finished = [...finished, { table, rows: result.totals.rows, scanned: result.totals.scanned, owners: result.totals.owners.length, hosts: result.totals.hosts.length }];
    }
    const nextTable = BACKFILL_TABLES[BACKFILL_TABLES.indexOf(table) + 1];
    const allDone = result.done && !nextTable;
    if (args.auto && !allDone) {
      const next = result.done
        ? { table: nextTable, totals: undefined, cursor: undefined }
        : { table, totals: result.totals, cursor: result.cursor };
      await ctx.scheduler.runAfter(0, internal.remoteAddressBackfill.run, { dryRun, auto: true, finished, ...next });
    }
    const summary = {
      table,
      dryRun,
      done: result.done,
      cursor: result.cursor,
      page: result.page,
      totals: { scanned: result.totals.scanned, rows: result.totals.rows, owners: result.totals.owners.length, hosts: result.totals.hosts.length },
      finished,
      allDone: args.auto ? allDone : undefined,
    };
    console.log(JSON.stringify({ remoteAddressBackfill: summary }));
    return summary;
  },
});
