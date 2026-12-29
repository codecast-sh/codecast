// Pure readers of GitHub pull request and review payloads, in the shapes the
// pull_requests and reviews rows store (githubWebhooks.ts writes them).

import { v } from "convex/values";

// GitHub's review states, mapped onto the ones this schema stores. A dismissed
// review has been withdrawn: it stays in the history as dismissed, and the
// review decision counts it as nothing.
export function mapReviewState(state: string | undefined): "approved" | "changes_requested" | "commented" | "dismissed" {
  const normalized = (state ?? "").toLowerCase();
  if (normalized === "approved") return "approved";
  if (normalized === "changes_requested") return "changes_requested";
  if (normalized === "dismissed") return "dismissed";
  return "commented";
}

export const autoMergeValidator = v.union(v.null(), v.object({ merge_method: v.optional(v.string()), enabled_by: v.optional(v.string()) }));

/** GitHub's auto-merge request on a pull request payload, in the row's shape. */
export function autoMergeFrom(prPayload: any): { merge_method?: string; enabled_by?: string } | null {
  const auto = prPayload?.auto_merge;
  if (!auto) return null;
  return { merge_method: auto.merge_method ?? undefined, enabled_by: auto.enabled_by?.login ?? undefined };
}

/** GitHub's labels and assignees on a pull request payload, in the row's shape. */
export function prMetadataFrom(prPayload: any): {
  labels: Array<{ name: string; color?: string }>;
  assignees: string[];
} {
  return {
    labels: (prPayload?.labels ?? [])
      .filter((l: any) => typeof l?.name === "string")
      .map((l: any) => ({ name: l.name as string, color: typeof l.color === "string" ? l.color : undefined })),
    assignees: (prPayload?.assignees ?? []).map((a: any) => a?.login).filter((l: any) => typeof l === "string"),
  };
}

/**
 * When a push happened: GitHub's own `pushed_at` (whole seconds), so a push that came late lands where it belongs.
 * Its arrival only when the payload has none: mixing the two would swap a push that came slowly with the one after it.
 */
export function pushTime(payload: any, arrivedAt: number): number {
  const pushed = payload?.repository?.pushed_at;
  const at = typeof pushed === "number" ? pushed * 1000 : Date.parse(pushed ?? "");
  return Number.isFinite(at) ? at : arrivedAt;
}
