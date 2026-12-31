import type { Id } from "../_generated/dataModel";
import { getSystemConfig } from "./systemConfigRead";

/** Records are being kept; review on January 10. */
export const RECORDS_KEPT: boolean = true;

/** system_config key: the accounts whose machine logs are being kept, a JSON list of user ids. Absent or [] = off. A log
 *  line names its account and no workspace, so the list keeps all of an account's lines, whatever workspace its machines
 *  work in. Written by daemonLogs.setKeptLogAccounts. */
export const KEPT_LOG_ACCOUNTS_KEY = "kept_log_accounts";

/** The accounts whose logs are being kept, read afresh on every call. Null = the setting is there and cannot be read: a
 *  scheduled delete must then delete nothing at all. */
export async function keptLogAccounts(ctx: { db: any }): Promise<Set<string> | null> {
  try {
    const raw = await getSystemConfig(ctx, KEPT_LOG_ACCOUNTS_KEY);
    if (raw === null) return new Set();
    const ids: unknown = JSON.parse(raw);
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && ctx.db.normalizeId("users", id) === id)) return null;
    return new Set(ids);
  } catch {
    return null;
  }
}

/** A person's own request deletes their logs whether or not they are being kept. The log says how many went, and no more. */
export async function noteRequestedLogDelete(ctx: { db: any }, userId: Id<"users">, count: number): Promise<void> {
  if (!count) return;
  const kept = await keptLogAccounts(ctx);
  if (!kept || kept.has(String(userId))) console.log(`kept logs: a person's own request deleted ${count} line(s)${kept ? "" : "; the setting cannot be read"}`);
}
