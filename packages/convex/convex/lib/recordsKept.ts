import type { Id } from "../_generated/dataModel";
import { getSystemConfig } from "./systemConfigRead";

/** Records are being kept; review on January 10. */
export const RECORDS_KEPT: boolean = true;

/** system_config key: the accounts whose machine logs are being kept, a JSON list of user ids. Absent or [] = off. A log
 *  line names its account and no workspace, so the list keeps all of an account's lines, whatever workspace its machines
 *  work in. Written by daemonLogs.setKeptLogAccounts. */
export const KEPT_LOG_ACCOUNTS_KEY = "kept_log_accounts";

/** system_config key: the workspaces whose replaced Vault values and expired temporary sessions are being kept, a JSON list
 *  of `team:<id>` and `user:<id>`. Absent or [] = off. Written by sessionDelete.setKeptWorkspaces. */
export const KEPT_WORKSPACES_KEY = "kept_workspaces";

/** A list setting, read afresh on every call. Null = it is there and cannot be read: a scheduled delete must then delete
 *  nothing at all. */
async function keptList(ctx: { db: any }, key: string, valid: (entry: string) => boolean): Promise<Set<string> | null> {
  try {
    const raw = await getSystemConfig(ctx, key);
    if (raw === null) return new Set();
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) && list.every((entry) => typeof entry === "string" && valid(entry)) ? new Set(list) : null;
  } catch {
    return null;
  }
}

/** Replaces a list setting as a whole. */
export async function setKeptList(ctx: { db: any }, key: string, list: string[]): Promise<void> {
  const value = { value: JSON.stringify([...new Set(list)]), updated_at: Date.now() };
  const row = await ctx.db.query("system_config").withIndex("by_key", (q: any) => q.eq("key", key)).unique();
  if (row) await ctx.db.patch(row._id, value);
  else await ctx.db.insert("system_config", { key, ...value });
}

/** The accounts whose logs are being kept; null when the setting cannot be read. */
export const keptLogAccounts = (ctx: { db: any }) => keptList(ctx, KEPT_LOG_ACCOUNTS_KEY, (id) => ctx.db.normalizeId("users", id) === id);

/** A workspace key's table and id, or null when it is neither a team's nor a person's. */
export function workspaceKeyParts(ctx: { db: any }, key: string): { table: "teams" | "users"; id: string } | null {
  const [kind, id = ""] = [key.slice(0, 5), key.slice(5)];
  const table = kind === "team:" ? "teams" : kind === "user:" ? "users" : null;
  return table && ctx.db.normalizeId(table, id) === id ? { table, id } : null;
}

/** The workspaces whose records are being kept; null when the setting cannot be read, which the caller's log then says. */
export async function keptWorkspaces(ctx: { db: any }, job: string): Promise<Set<string> | null> {
  const kept = await keptList(ctx, KEPT_WORKSPACES_KEY, (key) => workspaceKeyParts(ctx, key) !== null);
  if (!kept) console.error(`${KEPT_WORKSPACES_KEY} cannot be read: ${job} deleted nothing in this pass`);
  return kept;
}

/** The same for a temporary session its person asked to delete, said once, when its conversation goes. */
export function noteRequestedSessionDelete(readable: boolean): void {
  console.log(`kept sessions: a person's own request deleted 1 session${readable ? "" : "; the setting cannot be read"}`);
}

/** A person's own request deletes their logs whether or not they are being kept. The log says how many went, and no more. */
export async function noteRequestedLogDelete(ctx: { db: any }, userId: Id<"users">, count: number): Promise<void> {
  if (!count) return;
  const kept = await keptLogAccounts(ctx);
  if (!kept || kept.has(String(userId))) console.log(`kept logs: a person's own request deleted ${count} line(s)${kept ? "" : "; the setting cannot be read"}`);
}
