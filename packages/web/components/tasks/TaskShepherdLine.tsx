"use client";

// The Shepherd line on a task page (docs/architecture/task-shepherd.md), the way the pull request page has one: which
// session hears the answer on this task, and what it will do next. A teammate who can read the task but not the session
// sees that it is shepherded and nothing else. It paints from the store (hooks/useSyncTaskShepherd).

import { useMemo, useState } from "react";
import { Radio } from "lucide-react";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { useT } from "../../hooks/useI18n";
import { useSyncTaskShepherd, useTaskShepherd, type TaskShepherdLineRow } from "../../hooks/useSyncTaskShepherd";
import { ownsConversationAccount, taskLinkedConversationIds } from "../../lib/liveEntities";
import { useInboxStore } from "../../store/inboxStore";
import { EntityIdPill } from "../EntityIdPill";

type TaskLike = { _id: string; short_id?: string; status?: string; created_from_conversation?: string | null; conversation_ids?: string[] | null };

const TONE: Record<string, string> = {
  idle: "text-sol-text-dim",
  told: "text-sol-text-dim",
  waiting: "text-sol-cyan",
  sent: "text-sol-cyan",
  limited: "text-sol-yellow",
  paused: "text-sol-yellow",
  off: "text-sol-text-dim",
};

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The viewer's own sessions on the task, newest linked first: the ones that can shepherd it. */
function useOwnTaskSessions(task: TaskLike): Array<{ id: string; title: string }> {
  const ids = useMemo(() => taskLinkedConversationIds(task), [task.created_from_conversation, task.conversation_ids]);
  // A digest of what the picker shows, so a heartbeat on any session re-renders nothing here.
  const sig = useInboxStore((s) => ids.map((id) => {
    const conv = (s as any).conversations?.[id];
    const row = (s as any).sessions?.[id];
    return ownsConversationAccount(conv ?? row, (s as any).currentUser?._id) ? `${id}\u0001${row?.title ?? conv?.title ?? ""}` : "";
  }).filter(Boolean).join("\u0002"));
  return useMemo(() => sig.split("\u0002").filter(Boolean).map((part) => {
    const [id, title] = part.split("\u0001");
    return { id, title: title || "Untitled session" };
  }), [sig]);
}

function stateWords(t: ReturnType<typeof useT>, line: TaskShepherdLineRow): string {
  const waiting = line.waiting ?? 0;
  switch (line.state) {
    case "waiting": return t("{count, plural, one {# thing waits} other {# things wait}}", { count: waiting });
    case "sent": return t("Message sent, not read yet");
    case "told": return t("Last message read");
    case "paused": return t("Paused, {count, plural, one {# thing kept} other {# things kept}}", { count: waiting });
    case "limited": return t("Held until {time}, {count, plural, one {# waiting} other {# waiting}}", { time: line.limited_until ? clock(line.limited_until) : "", count: waiting });
    default: return t("Waiting for an answer");
  }
}

export function TaskShepherdLine({ task }: { task: TaskLike }) {
  const t = useT();
  const [picking, setPicking] = useState(false);
  useSyncTaskShepherd(task.short_id ?? task._id);
  const line = useTaskShepherd(task._id);
  const choices = useOwnTaskSessions(task);
  const setTaskShepherd = useInboxStore((s) => s.setTaskShepherd);
  const done = isTerminalTaskStatus(task.status ?? "");
  const on = line?.enabled === true;

  if (!on) {
    if (done || choices.length === 0) return null;
    return (
      <div className="flex items-center gap-2 flex-wrap mb-4">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-sol-border px-2.5 py-0.5 text-meta text-sol-text-muted hover:text-sol-text hover:border-sol-cyan/50 transition-colors"
          onClick={() => setPicking((v) => !v)}
        >
          <Radio className="w-3 h-3" />
          {t("Shepherd this task")}
        </button>
        {picking && choices.map((choice) => (
          <button
            key={choice.id}
            type="button"
            className="rounded-full border border-sol-border/50 px-2 py-0.5 text-meta text-sol-text-muted hover:text-sol-cyan hover:border-sol-cyan/40 transition-colors max-w-[220px] truncate"
            onClick={() => { setTaskShepherd(task._id, choice.id, true, { title: choice.title }); setPicking(false); }}
          >
            {choice.title}
          </button>
        ))}
      </div>
    );
  }

  const state = line?.state;
  return (
    <div className="mb-4">
      <div className="inline-flex items-center gap-2 max-w-full rounded-full border border-sol-border/50 bg-sol-bg-alt/40 pl-2.5 pr-1 py-0.5 text-meta flex-wrap">
        <span className="inline-flex items-center gap-1.5 text-sol-text-dim">
          <Radio className="w-3 h-3" />
          {t("Shepherd")}
        </span>
        {line?.session ? (
          <span className="min-w-0 max-w-[16rem] truncate">
            <EntityIdPill type="session" id={line.session.id} fallback={line.session.title ?? t("Agent session")} />
          </span>
        ) : (
          <span className="text-sol-text-muted">{t("A teammate's session")}</span>
        )}
        {state && <span className={TONE[state] ?? "text-sol-text-dim"}>{stateWords(t, line!)}</span>}
        {line?.mine && (
          <button
            type="button"
            className="rounded-full px-2 py-0.5 text-sol-text-muted hover:text-sol-text hover:bg-sol-bg-highlight transition-colors"
            onClick={() => setTaskShepherd(task._id, undefined, false)}
          >
            {t("Stop")}
          </button>
        )}
      </div>
      {line?.kept && <div className="mt-1 text-meta text-sol-yellow first-letter:uppercase">{line.kept}</div>}
      {state === "limited" && <div className="mt-1 text-meta text-sol-text-dim">{t("At most {count} messages an hour", { count: line!.per_hour ?? 6 })}</div>}
    </div>
  );
}
