import { threadStateShown, type ThreadStateFields } from "@codecast/shared/contracts";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { usePriorityPinLine } from "./usePriorityPinLine";

/**
 * The plan a session's header draws a chip for, or null. A session bound to
 * its priority's own plan already names that priority in the line under its
 * pinned state: a plan chip of the same name would show it twice, so the line
 * stands alone while it shows.
 */
export function usePlanChipId(
  conversationId: string,
  conversation: (ThreadStateFields & { active_plan_id?: Id<"plans"> | null; message_count?: number | null }) | null | undefined,
): Id<"plans"> | null {
  const priorityLine = usePriorityPinLine(conversationId);
  const planId = conversation?.active_plan_id ?? null;
  if (!planId) return null;
  const named = priorityLine?.plan_id === String(planId) && threadStateShown(conversation, conversation?.message_count ?? 0);
  return named ? null : planId;
}
