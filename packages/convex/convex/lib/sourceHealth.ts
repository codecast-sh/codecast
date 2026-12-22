// A polled source's connection health (docs/architecture/external-data.md X1,
// "Lost connections"). One rule for every adapter that polls through a
// connection (app watches, the Sentry poll, PostHog metric watches): a poll
// that finds no connection, or a vendor that refuses the token, puts the
// source in `error` with the reason on `last_error`. Every poller reads only
// active sources, so polling stops there instead of failing (and auditing)
// on every tick. Storing a connection again resumes the workspace's errored
// sources of that provider, and so does a person's resume.
// A leaf: ingest.ts, tokenConnectors.ts and the adapters all use it.
import type { Doc } from "../_generated/dataModel";
import { refreshAppManifestSoon } from "./appSource";

/** A vendor answer that means the credential no longer works: no retry will fix it. */
export const isTokenRefusal = (status: number | undefined): boolean => status === 401 || status === 403;

const ERROR_CHARS = 500;

/**
 * The source stops on its lost connection, naming the cause. A paused source
 * stays paused (a person's pause outranks a poller's error); a repeat of the
 * same error writes nothing.
 */
export async function markConnectionLost(ctx: { db: any }, source: Doc<"event_sources">, error: string, now = Date.now()): Promise<boolean> {
  if (source.status === "paused") return false;
  const last_error = error.slice(0, ERROR_CHARS);
  if (source.status === "error" && source.last_error === last_error) return false;
  await ctx.db.patch(source._id, { status: "error", last_error, signature_refused_since: undefined, updated_at: now });
  return true;
}

/** How long an app may refuse codecast's signature, with no call accepted between, before its source stops. */
export const SIGNATURE_REFUSAL_GRACE_MS = 10 * 60_000;

/**
 * What an app checked by signature answered. It checks against public keys it fetches from codecast, so while
 * codecast is slow it refuses good signatures, on every call it gets in that moment: a refusal means a lost
 * connection only once it has lasted. True when this one stopped the source.
 */
export async function noteSignatureAnswer(ctx: { db: any }, source: Doc<"event_sources">, refusal: string | undefined, now = Date.now()): Promise<boolean> {
  if (source.status !== "active") return false;
  const since = source.signature_refused_since;
  if (refusal === undefined) {
    if (since !== undefined) await ctx.db.patch(source._id, { signature_refused_since: undefined });
    return false;
  }
  if (since !== undefined && now - since >= SIGNATURE_REFUSAL_GRACE_MS) return markConnectionLost(ctx, source, refusal, now);
  if (since === undefined) await ctx.db.patch(source._id, { signature_refused_since: now });
  return false;
}

/** The reason a source stops on when its app keeps refusing the signature. */
export const signatureRefusal = (source: Pick<Doc<"event_sources">, "short_id" | "workspace">, status: number | undefined): string =>
  `the app refused codecast's signature (${status}): its codecast.json must name ${source.short_id} (${source.workspace})`;

/**
 * A connection was stored for `provider` in `workspace`: every source of that
 * provider there that stopped on an error polls again at once. A source that
 * named a connection row since deleted reads through the workspace's current
 * one from now on (tokenConnectors.connectionIdForSource). An app source
 * also refetches its manifest.
 */
export async function resumeSourcesOnConnect(ctx: { db: any; scheduler: any }, provider: string, workspace: string, now = Date.now()): Promise<number> {
  const rows: Doc<"event_sources">[] = await ctx.db
    .query("event_sources")
    .withIndex("by_workspace_name", (q: any) => q.eq("workspace", workspace))
    .take(500);
  let resumed = 0;
  for (const row of rows) {
    if (row.provider !== provider || row.status !== "error") continue;
    const named = row.connection_id ? await ctx.db.get(row.connection_id) : null;
    await ctx.db.patch(row._id, {
      status: "active",
      last_error: undefined,
      updated_at: now,
      ...(row.connection_id && !named ? { connection_id: undefined } : {}),
      ...(provider === "app" ? { next_watch_at: now } : {}),
    });
    resumed++;
  }
  if (provider === "app") await refreshAppManifestSoon(ctx, workspace);
  return resumed;
}
