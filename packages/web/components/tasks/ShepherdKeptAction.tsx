"use client";

// A comment the shepherd kept back instead of waking its session for (docs/architecture/task-shepherd.md T4b) carries one
// action in the task's thread: "Tell the session". Why it was kept is its hover. Only the person whose shepherd it is
// sees it, and a comment deleted since, or one already told, carries nothing.

import { useT } from "../../hooks/useI18n";
import { useShepherdWrite } from "../../hooks/useShepherdWrite";
import { useTaskShepherd } from "../../hooks/useSyncTaskShepherd";
import { trackerName } from "../../lib/trackerLook";
import { useInboxStore } from "../../store/inboxStore";
import { ShortcutTooltip } from "../ShortcutTooltip";

export function ShepherdKeptAction({ taskId, commentId }: { taskId: string; commentId: string }) {
  const t = useT();
  const line = useTaskShepherd(taskId);
  const write = useShepherdWrite(taskId);
  const kept = line?.mine ? line.kept?.find((k) => k.comment_id === commentId) : undefined;
  if (!kept) return null;
  const where = trackerName(kept.where);
  const why = kept.why === "role" ? t("{where} did not say they may act on this task, so it did not wake the session", { where }) : t("{where} did not say who wrote it, so it did not wake the session", { where });
  return (
    <ShortcutTooltip label={why} eager>
      <button
        type="button"
        aria-label={`${t("Tell the session")}. ${why}`}
        className="ml-auto flex-shrink-0 rounded-full border border-sol-border/50 px-2 py-0.5 text-meta text-sol-text-muted hover:text-sol-cyan hover:border-sol-cyan/40 transition-colors"
        onClick={() => write(() => useInboxStore.getState().tellTaskShepherd(taskId, { comment_id: commentId }))}
      >
        {t("Tell the session")}
      </button>
    </ShortcutTooltip>
  );
}
