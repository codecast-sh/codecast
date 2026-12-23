// Pure readers of GitHub pull request and review payloads, in the shapes the
// pull_requests and reviews rows store (githubWebhooks.ts writes them).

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

/** Slower than this from GitHub to here, and a push is placed by GitHub's own time. */
const PUSH_LATE_MS = 10_000;

/**
 * When a push happened. Its arrival, which orders two pushes of one second, unless it came late (sent again, or held
 * back while the backend was full): then GitHub's `pushed_at`, in whole seconds, so it lands behind the pushes that
 * followed it. Main's order decides what deploys, and a late push must not make an old commit the newest.
 */
export function pushTime(payload: any, arrivedAt: number): number {
  const pushed = payload?.repository?.pushed_at;
  const at = typeof pushed === "number" ? pushed * 1000 : Date.parse(pushed ?? "");
  return arrivedAt - at > PUSH_LATE_MS ? at : arrivedAt;
}
