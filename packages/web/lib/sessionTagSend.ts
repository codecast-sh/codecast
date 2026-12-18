// Bringing teammates someone @-tagged into a session they cannot see (convex
// sessionTags.ts). The tag itself is told from the send path; what waits here
// is the runner's bring-in, confirmed in the request card's review
// (components/SessionTagReview), which grants it (store bringIntoSession).

import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../store/inboxStore";

export async function bringIntoSession(conversationId: string, people: Array<{ id: string; name: string }>): Promise<void> {
  // A failed dispatch is reported by the outbox itself.
  const res = (await useInboxStore.getState().bringIntoSession(conversationId, people.map((p) => p.id)).catch(() => null)) as { brought: Array<{ name: string }> } | { error: string } | null;
  if (!res) return;
  if ("error" in res) toast.error(res.error);
  else if (res.brought.length) toast.success(tActive("Brought in {names}", { names: res.brought.map((p) => p.name).join(", ") }));
  else toast.error(tActive("{names} is no longer on this session's team", { names: people.map((p) => p.name).join(", ") }));
}

/** The tagger's own tags that wait on the runner (collabRequests gives a non-runner only those). */
export const waitingOnRunner = <R extends { status: string; tagged_by?: unknown; can_bring_in?: boolean }>(rows: R[]): R[] =>
  rows.filter((r) => r.status === "requested" && r.tagged_by && !r.can_bring_in);
