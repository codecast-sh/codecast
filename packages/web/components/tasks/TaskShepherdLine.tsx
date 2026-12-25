"use client";

// The Shepherd line on a task page (docs/architecture/task-shepherd.md), the way the pull request page has one: which
// session hears the answer on this task, and what it will do next. A teammate who can read the task but not the session
// sees that it is shepherded and nothing else. It paints from the store (hooks/useSyncTaskShepherd).

import { useMemo, useState } from "react";
import { Radio } from "lucide-react";
import { toast } from "sonner";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { useT } from "../../hooks/useI18n";
import { useSyncTaskShepherd, useTaskShepherd, type TaskShepherdLineRow } from "../../hooks/useSyncTaskShepherd";
import { ownsConversationAccount, taskLinkedConversationIds } from "../../lib/liveEntities";
import { useInboxStore } from "../../store/inboxStore";
import { isRefusedDispatchError } from "../../store/mutativeMiddleware";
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

const PROVIDERS: Record<string, string> = { github: "GitHub", linear: "Linear", kaneo: "Kaneo" };

/** Why a shepherd stopped by itself, in a word or two. A person's own stop needs none. */
function offWords(t: ReturnType<typeof useT>, reason: string | undefined): string | null {
  switch (reason) {
    case "stopped": return t("Stopped");
    case "killed": return t("Its session was killed");
    case "session": return t("Its session is gone");
    case "access": return t("Access lost");
    default: return null;
  }
}

/** The server's refusal without the transport's wrapping: "A teammate already shepherds ct-1: they turn it off first". */
const refusalText = (error: unknown): string => String((error as Error)?.message ?? error).replace(/^[\s\S]*Uncaught Error:\s*/, "").replace(/\s+at\s+handler[\s\S]*$/, "").trim();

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

function keptWords(t: ReturnType<typeof useT>, kept: NonNullable<TaskShepherdLineRow["kept"]>): string {
  const names = kept.slice(0, 3).map((k) => [k.who, PROVIDERS[k.where] ?? k.where].filter(Boolean).join(", ")).join("; ");
  return t("{count} kept: {names}", { count: kept.length, names }) + (kept.length > 3 ? t(" and {count} more", { count: kept.length - 3 }) : "");
}

export function TaskShepherdLine({ task }: { task: TaskLike }) {
  const t = useT();
  const [picking, setPicking] = useState(false);
  useSyncTaskShepherd(task.short_id ?? task._id);
  const line = useTaskShepherd(task._id);
  const choices = useOwnTaskSessions(task);
  const setTaskShepherd = useInboxStore((s) => s.setTaskShepherd);
  const tellTaskShepherd = useInboxStore((s) => s.tellTaskShepherd);
  const restoreTaskShepherd = useInboxStore((s) => s.restoreTaskShepherd);
  // A write the server refuses puts the row back as it was and says why.
  const write = (run: () => Promise<unknown>) => {
    const before = (useInboxStore.getState() as any).taskShepherds?.[task._id];
    run().catch((error: unknown) => {
      if (!isRefusedDispatchError(error)) return;
      restoreTaskShepherd(task._id, before);
      toast.error(refusalText(error));
    });
  };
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
        {offWords(t, line?.off_reason) && <span className="text-meta text-sol-text-dim">{offWords(t, line?.off_reason)}</span>}
        {picking && choices.map((choice) => (
          <button
            key={choice.id}
            type="button"
            className="rounded-full border border-sol-border/50 px-2 py-0.5 text-meta text-sol-text-muted hover:text-sol-cyan hover:border-sol-cyan/40 transition-colors max-w-[220px] truncate"
            onClick={() => { write(() => setTaskShepherd(task._id, choice.id, true, { title: choice.title })); setPicking(false); }}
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
        {line?.mine && state === "paused" && line.trigger_id && (
          <button
            type="button"
            className="rounded-full px-2 py-0.5 text-sol-cyan hover:bg-sol-bg-highlight transition-colors"
            onClick={() => useInboxStore.getState().triggerAction(line.trigger_id!, "resume")}
          >
            {t("Resume")}
          </button>
        )}
        {line?.mine && (
          <button
            type="button"
            className="rounded-full px-2 py-0.5 text-sol-text-muted hover:text-sol-text hover:bg-sol-bg-highlight transition-colors"
            onClick={() => write(() => setTaskShepherd(task._id, undefined, false))}
          >
            {t("Stop")}
          </button>
        )}
      </div>
      {!!line?.kept?.length && (
        <div className="mt-1 flex items-center gap-2 flex-wrap text-meta">
          <span className="text-sol-yellow">{keptWords(t, line.kept)}</span>
          {line.mine && (
            <button
              type="button"
              className="rounded-full border border-sol-border/50 px-2 py-0.5 text-sol-text-muted hover:text-sol-cyan hover:border-sol-cyan/40 transition-colors"
              onClick={() => write(() => tellTaskShepherd(task._id))}
            >
              {t("Tell the session")}
            </button>
          )}
        </div>
      )}
      {state === "limited" && <div className="mt-1 text-meta text-sol-text-dim">{t("At most {count} messages an hour", { count: line!.per_hour ?? 6 })}</div>}
    </div>
  );
}
