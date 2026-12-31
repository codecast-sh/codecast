import { useInboxStore } from "../store/inboxStore";
import { useCallback } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { applyCollectionFeed, useFeederError } from "./useSyncCollection";
import { confirmPages } from "../lib/pageConfirmed";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useConvexSync } from "./useConvexSync";

const api = _api as any;

/** One published page as an embed needs it (artifacts.embedInfo), kept in the store's pageEmbeds by slug. */
export type PageInfo = {
  _id: string;
  slug: string;
  /** Deleted, or never existed. */
  missing?: true;
  gated?: boolean;
  /** Gated, and this viewer has no way in: the embed links out. */
  locked?: true;
  title?: string;
  version?: number;
  kind?: string;
  /** When an open page stops existing, in ms. */
  expires_at?: number;
  /** `cast publish` stored a capture (pageThumbUrl); never set on a gated page, whose capture is not served. */
  thumb?: boolean;
  /** The gate tokens the serve route reads, for a gated page this viewer may open. */
  k?: string | null;
  e?: string | null;
  /** The member token of a page closed to named accounts: a regulated team's, or a decision card's. */
  m?: string | null;
};

export type PageRef = { slug: string; decision?: string | null };

/** The "&m=..&k=..&e=.." a frame or pane address needs to pass a page's gates; empty for an open page. */
export function pageGateKeys(info: PageInfo | undefined): string {
  if (!info?.gated) return "";
  return `${info.m ? `&m=${info.m}` : ""}${info.k ? `&k=${info.k}` : ""}${info.e ? `&e=${info.e}` : ""}`;
}

const selectRows = (rows: any) => (Array.isArray(rows) ? rows.map((r) => ({ ...r, _id: r.slug })) : rows);

// A slug lookup cannot speak for a decision reader. Only the foreground
// feed can grant or revoke gated access. A public page becoming gated must
// still drop out of the warm set, and a deletion applies in either context.
export function applyPageInfo(rows: Omit<PageInfo, "_id">[], scope?: "publicOnly") {
  if (!Array.isArray(rows)) return;
  confirmPages(rows);
  const stored = (useInboxStore.getState() as any).pageEmbeds;
  const selected = scope === "publicOnly" ? rows.flatMap(row => {
    if (!row.gated) return [row];
    if (stored?.[row.slug]?.gated !== false) return [];
    return [{ slug: row.slug, gated: true, locked: true as const }];
  }) : rows;
  if (selected.length) applyCollectionFeed("pageEmbeds", selected, selectRows);
}

/** Feeds pageEmbeds from artifacts.embedInfo once the caller says the viewer is settled. Web's usePageEmbedFeed
 *  (./usePageInfo) decides that from its stored token and the server's word; the phone, always signed in, from
 *  Convex auth. Free of web-only auth imports so the phone's bundle can reach it. */
export function usePageEmbedQuery(args: { pages: Array<{ slug: string; decision?: string }> } | "skip", scope?: "publicOnly") {
  const { data, error } = useQueryNoThrow(api.artifacts.embedInfo, args as any);
  useFeederError("artifacts.embedInfo", error);
  useConvexSync(data, useCallback((payload: any) => applyPageInfo(payload, scope), [scope]));
  return { ready: data !== undefined, error };
}
