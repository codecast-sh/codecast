"use client";
// The task a change is for, as one fact of its page (docs/architecture/changes.md CH12), and the press that names another.
import { useState } from "react";
import { Pencil, Target } from "lucide-react";
import { useT } from "../../../hooks/useI18n";
import type { CodeChangeView } from "../../../lib/changes/record";
import { refused } from "../../../lib/changes/refused";
import { useInboxStore } from "../../../store/inboxStore";
import { Skeleton } from "../../ui/skeleton";
import { ChangeTaskRow } from "../ChangeRecordHead";

/** `settled`: the change's own read has answered, one way or the other. */
export function ChangeTask({ change, settled }: { change: CodeChangeView; settled: boolean }) {
  const t = useT();
  // The one just picked, by the name the palette gave it, until the change's own read names it.
  const [picked, setPicked] = useState<{ id: string; label: string } | null>(null);
  const named = change.task_id && !change.task && picked?.id === change.task_id ? picked.label : null;
  const linked = !!change.task || !!named;
  const pick = () => {
    const store = useInboxStore.getState();
    store.openPalette({
      pick: {
        title: t("The task this change is for"),
        kinds: ["task"],
        exclude: change.task_id ? [change.task_id] : [],
        ...(change.task_id ? { extras: [{ key: "none", label: t("No task") }] } : {}),
        onPick: (target) => {
          if (target.kind !== "extra" && target.kind !== "task") return;
          setPicked(target.kind === "task" ? { id: target.id, label: target.label } : null);
          useInboxStore.getState().linkCodeChangeTask(change.short_id, target.kind === "extra" ? null : target.id).catch(refused);
        },
      },
    });
  };
  return (
    <span className="cho-task" data-change-task={linked ? "linked" : change.task_id ? "unread" : "none"}>
      {linked ? (
        <>
          {named ? <span className="chr-task"><span>{t("For")}</span><span className="cho-cut">{named}</span></span> : <ChangeTaskRow change={change} />}
          <button type="button" className="cho-icon cho-reveal" onClick={pick} aria-label={t("Change the task")} title={t("Change the task")} data-change-task-edit><Pencil aria-hidden /></button>
        </>
      ) : change.task_id && !settled ? (
        <Skeleton className="h-4 w-48" />
      ) : (
        <button type="button" className="cho-quiet cho-reveal-touch" onClick={pick} data-change-task-edit><Target aria-hidden /><span>{t("Link a task")}</span></button>
      )}
    </span>
  );
}
