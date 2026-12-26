// The text of one earlier round of a plan, from the store. A round's text never changes (convex plan_rounds point at a version
// row, written once), so it is fetched once and kept: the query is skipped while the store holds the row, and the row is
// pinned while a surface reads it (lib/detailRows). Local-first: the Changes view paints from the row, never from the query.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { cachedAt, pinDetailRows } from "../lib/detailRows";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

export type PlanRoundRow = { _id: string; plan_id: string; round: number; text: string; hash: string; path?: string; _cachedAt: number };

export const planRoundKey = (planId: string, round: number): string => `${planId}:${round}`;

export type PlanRoundText = { row: PlanRoundRow | undefined; state: "loading" | "ready" | "unreadable" };

export function usePlanRoundText(planId: string | undefined, round: number | undefined): PlanRoundText {
  const key = planId && round ? planRoundKey(planId, round) : null;
  const row = useInboxStore((s) => (key ? ((s as any).planRounds?.[key] as PlanRoundRow | undefined) : undefined));
  const opts = useMemo(() => ({
    select: (data: { round: number; text: string; hash: string; path?: string } | null) => (data && key && planId
      ? [{ _id: key, plan_id: planId, round: data.round, text: data.text, hash: data.hash, ...(data.path ? { path: data.path } : {}), _cachedAt: cachedAt(undefined, Date.now()) }]
      : []),
  }), [key, planId]);
  const { refused, error } = useSyncCollection("planRounds", api.reviewNotes.planRoundOf, key && !row ? { plan_id: planId, round } : "skip", opts);
  useWatchEffect(() => (key ? pinDetailRows("planRounds", [key]) : undefined), [key]);
  return { row, state: row ? "ready" : refused || error ? "unreadable" : "loading" };
}
