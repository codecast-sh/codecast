"use client";

// Turning a task's shepherd on: one item in the task's ⋯ menu, beside Watch. With one session of the person's on the
// task it turns on at once. With several, the item asks "with which" as a second step in the same menu, so the menu is
// no longer for everybody who has one session. None, a finished task, or a shepherd already on: no item (the mark on
// the session's row has Stop).

import { useState } from "react";
import { Radio } from "lucide-react";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { useT } from "../../hooks/useI18n";
import { useOwnTaskSessions } from "../../hooks/useOwnTaskSessions";
import { useShepherdWrite } from "../../hooks/useShepherdWrite";
import { useTaskShepherd } from "../../hooks/useSyncTaskShepherd";
import { useInboxStore } from "../../store/inboxStore";

type TaskLike = { _id: string; status?: string; created_from_conversation?: string | null; conversation_ids?: string[] | null };

const ITEM = "w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-sol-text-muted transition-colors hover:bg-sol-bg-alt";

export function TaskShepherdMenuItem({ task }: { task: TaskLike }) {
  const t = useT();
  const [choosing, setChoosing] = useState(false);
  const line = useTaskShepherd(task._id);
  const sessions = useOwnTaskSessions(task);
  const write = useShepherdWrite(task._id);
  if (line?.enabled || sessions.length === 0 || isTerminalTaskStatus(task.status ?? "")) return null;
  const on = (choice: { id: string; title: string }) => write(() => useInboxStore.getState().setTaskShepherd(task._id, choice.id, true, { title: choice.title }));
  // The menu closes on any press inside it. The first step of several keeps it open.
  if (sessions.length === 1) return <button type="button" className={ITEM} onClick={() => on(sessions[0])}><Radio className="w-3.5 h-3.5" />{t("Shepherd this task")}</button>;
  return (
    <>
      <button type="button" className={ITEM} aria-expanded={choosing} onClick={(e) => { e.stopPropagation(); setChoosing((v) => !v); }}><Radio className="w-3.5 h-3.5" />{t("Shepherd with")}</button>
      {choosing && sessions.map((choice) => (
        <button key={choice.id} type="button" className={`${ITEM} pl-8`} onClick={() => on(choice)}><span className="truncate">{choice.title}</span></button>
      ))}
    </>
  );
}
