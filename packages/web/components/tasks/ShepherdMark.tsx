"use client";

// The one quiet mark of a task's shepherd (docs/architecture/task-shepherd.md). At rest the page says nothing about it
// beyond this mark beside the session's name: how messages travel is the hover's business, and Stop or Resume is the
// mark's menu. It paints from the store (hooks/useSyncTaskShepherd), never from a query.

import { useState } from "react";
import { Pause, Radio } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useShepherdWrite } from "../../hooks/useShepherdWrite";
import { useTaskShepherd, type TaskShepherdLineRow } from "../../hooks/useSyncTaskShepherd";
import { keptChangesOf, shepherdLookOf, type ShepherdLook } from "../../lib/taskShepherdLook";
import { useInboxStore } from "../../store/inboxStore";
import { ShortcutTooltip } from "../ShortcutTooltip";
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

/** The mark's hover: the state as the label, and what else is worth a line (the limit, what is kept) as its hint. */
function hoverOf(t: T, look: ShepherdLook, line: TaskShepherdLineRow): { label: string; hint?: string } {
  if (look === "teammate") return { label: t("A teammate's session") };
  if (look === "off") return { label: offWords(t, line.off_reason) ?? "" };
  const more: string[] = [];
  if (line.state === "limited") more.push(t("At most {count} messages an hour", { count: line.per_hour ?? 6 }));
  const changes = keptChangesOf(line).length;
  if (line.mine && changes) more.push(t("{count, plural, one {# change kept} other {# changes kept}}, not sent yet", { count: changes }));
  return { label: stateWords(t, line), ...(more.length ? { hint: more.join(". ") } : {}) };
}

/** Radio with a slash through it: the shepherd turned itself off. Lucide has no such icon, so the slash is drawn here. */
function RadioSlashed({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M16.247 7.761a6 6 0 0 1 0 8.478" />
      <path d="M19.075 4.933a10 10 0 0 1 0 14.134" />
      <path d="M4.925 19.067a10 10 0 0 1 0-14.134" />
      <path d="M7.753 16.239a6 6 0 0 1 0-8.478" />
      <circle cx="12" cy="12" r="2" />
      <path d="M3 3l18 18" strokeWidth={2.6} />
    </svg>
  );
}

/** The mark itself, with its menu when the shepherd is the viewer's own. */
export function ShepherdMark({ taskId, line }: { taskId: string; line: TaskShepherdLineRow }) {
  const t = useT();
  const write = useShepherdWrite(taskId);
  const [menuOpen, setMenuOpen] = useState(false);
  const look = shepherdLookOf(line);
  if (!look) return null;
  const { label, hint } = hoverOf(t, look, line);
  const words = [label, hint].filter(Boolean).join(". ");
  // Three shapes at 12 px: the radio (on), a pause sign (paused) and the radio slashed (turned itself off). Only pause has a color.
  const icon = look === "paused"
    ? <Pause className="w-3 h-3 text-sol-yellow" strokeWidth={2.4} />
    : look === "off" ? <RadioSlashed className="w-3 h-3 text-sol-text-dim" /> : <Radio className="w-3 h-3 text-sol-text-dim" />;
  // The mark sits inside a session's row, which is a link: a press here is the mark's, never the row's.
  const stop = (e: React.SyntheticEvent) => { e.stopPropagation(); };
  const menu = line.mine && (look === "on" || look === "paused");
  if (!menu) {
    return (
      <ShortcutTooltip label={label} hint={hint} eager>
        <span data-shepherd-mark={look} role="img" tabIndex={0} aria-label={words} className="inline-flex flex-shrink-0 items-center rounded outline-none focus-visible:ring-1 focus-visible:ring-sol-cyan/50" onClick={stop}>{icon}</span>
      </ShortcutTooltip>
    );
  }
  const changes = keptChangesOf(line).length;
  return (
    <span className="inline-flex flex-shrink-0" onClick={(e) => { e.preventDefault(); stop(e); }}>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <ShortcutTooltip label={label} hint={hint} held={menuOpen} eager>
          <DropdownMenuTrigger asChild>
            <button type="button" data-shepherd-mark={look} aria-label={words} className="inline-flex items-center rounded p-0.5 -m-0.5 hover:bg-sol-bg-highlight transition-colors">{icon}</button>
          </DropdownMenuTrigger>
        </ShortcutTooltip>
        <DropdownMenuContent align="start" className="min-w-[9rem]">
          {look === "paused" && line.trigger_id && (
            <DropdownMenuItem onSelect={() => useInboxStore.getState().triggerAction(line.trigger_id!, "resume")}>{t("Resume shepherding")}</DropdownMenuItem>
          )}
          {changes > 0 && (
            <DropdownMenuItem onSelect={() => write(() => useInboxStore.getState().tellTaskShepherd(taskId, { changes: true }))}>
              {t("{count, plural, one {Send # kept change} other {Send # kept changes}}", { count: changes })}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => write(() => useInboxStore.getState().setTaskShepherd(taskId, undefined, false))}>{t("Stop shepherding")}</DropdownMenuItem>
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
