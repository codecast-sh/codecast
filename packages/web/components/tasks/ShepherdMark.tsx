"use client";

// The one quiet mark of a task's shepherd (docs/architecture/task-shepherd.md). At rest the page says nothing about it
// beyond this mark beside the session's name: how messages travel is the hover's business, and Stop or Resume is the
// mark's menu. It paints from the store (hooks/useSyncTaskShepherd), never from a query.

import { Pause, Radio } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useShepherdWrite } from "../../hooks/useShepherdWrite";
import { useTaskShepherd, type TaskShepherdLineRow } from "../../hooks/useSyncTaskShepherd";
import { keptChangesOf, shepherdLookOf, type ShepherdLook } from "../../lib/taskShepherdLook";
import { useInboxStore } from "../../store/inboxStore";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

type T = ReturnType<typeof useT>;

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Why a shepherd stopped by itself. A person's own stop, and the task's own end, get no mark. */
function offWords(t: T, reason: string | undefined): string | null {
  switch (reason) {
    case "stopped": return t("Stopped: its trigger was stopped");
    case "killed": return t("Off: its session was killed");
    case "session": return t("Off: its session is gone");
    case "access": return t("Off: its owner can no longer open the task");
    default: return null;
  }
}

function stateWords(t: T, line: TaskShepherdLineRow): string {
  const waiting = line.waiting ?? 0;
  switch (line.state) {
    case "waiting": return t("{count, plural, one {# thing waits} other {# things wait}}", { count: waiting });
    case "sent": return t("Message sent, not read yet");
    case "told": return t("Last message read");
    case "paused": return t("Paused, {count, plural, one {# thing kept} other {# things kept}}", { count: waiting });
    case "limited": return t("Held until {time}, {count} waiting", { time: line.limited_until ? clock(line.limited_until) : "", count: waiting });
    default: return t("Waiting for an answer");
  }
}

function hoverOf(t: T, look: ShepherdLook, line: TaskShepherdLineRow): string {
  if (look === "teammate") return t("A teammate's session");
  if (look === "off") return offWords(t, line.off_reason) ?? "";
  const lines = [stateWords(t, line)];
  if (line.state === "limited") lines.push(t("At most {count} messages an hour", { count: line.per_hour ?? 6 }));
  const changes = keptChangesOf(line).length;
  if (line.mine && changes) lines.push(t("{count, plural, one {# change kept} other {# changes kept}}, not sent yet", { count: changes }));
  return lines.join("\n");
}

/** The mark itself, with its menu when the shepherd is the viewer's own. */
export function ShepherdMark({ taskId, line }: { taskId: string; line: TaskShepherdLineRow }) {
  const t = useT();
  const write = useShepherdWrite(taskId);
  const look = shepherdLookOf(line);
  if (!look) return null;
  const hover = hoverOf(t, look, line);
  const icon = look === "paused"
    ? <Pause className="w-3 h-3 text-sol-yellow" strokeWidth={2.4} />
    : <Radio className={`w-3 h-3 ${look === "off" ? "text-sol-text-dim/50" : "text-sol-text-dim"}`} />;
  // The mark sits inside a session's row, which is a link: a press here is the mark's, never the row's.
  const stop = (e: React.SyntheticEvent) => { e.stopPropagation(); };
  const menu = line.mine && (look === "on" || look === "paused");
  if (!menu) return <span data-shepherd-mark={look} title={hover} aria-label={hover} className="inline-flex flex-shrink-0 items-center" onClick={stop}>{icon}</span>;
  const changes = keptChangesOf(line).length;
  return (
    <span className="inline-flex flex-shrink-0" onClick={(e) => { e.preventDefault(); stop(e); }}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" data-shepherd-mark={look} title={hover} aria-label={hover} className="inline-flex items-center rounded p-0.5 -m-0.5 hover:bg-sol-bg-highlight transition-colors">{icon}</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[9rem]">
          {look === "paused" && line.trigger_id && (
            <DropdownMenuItem onSelect={() => useInboxStore.getState().triggerAction(line.trigger_id!, "resume")}>{t("Resume")}</DropdownMenuItem>
          )}
          {changes > 0 && (
            <DropdownMenuItem onSelect={() => write(() => useInboxStore.getState().tellTaskShepherd(taskId, { changes: true }))}>
              {t("{count, plural, one {Send # kept change} other {Send # kept changes}}", { count: changes })}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => write(() => useInboxStore.getState().setTaskShepherd(taskId, undefined, false))}>{t("Stop")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/** The mark on the row of the session that shepherds the task, and nothing on any other row. */
export function TaskShepherdMark({ taskId, sessionId }: { taskId: string; sessionId: string }) {
  const line = useTaskShepherd(taskId);
  if (!line?.session || String(line.session.id) !== String(sessionId)) return null;
  return <ShepherdMark taskId={taskId} line={line} />;
}
