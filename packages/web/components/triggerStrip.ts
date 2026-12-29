// Which triggers the strip above a conversation shows (TriggerContextPanel),
// pure so the rules are tested without a DOM.
import { ARMED_STATUSES, compareTriggerRoster, isSpawnTriggerTask, spawnWakesCreatorOnFinish, type TaskRow } from "./triggerTasks";

// Pills the collapsed row shows before folding the rest into "+N".
const MAX_PILLS = 4;

// What the strip shows: every ARMED trigger (plus a live loop), in roster
// order. With nothing armed, fall back ONLY to a trigger this conversation is
// a RUN of: that provenance explains why the session exists, forever. A
// finished trigger on its home shows nothing: the injected turns already
// render inline, and a dead strip on a live session is noise.
export function liveTriggersFor(
  matched: TaskRow[],
  loopRow: TaskRow | null,
  conversationId: string,
  sessionId?: string | null,
  agentTaskId?: string | null,
): TaskRow[] {
  const armed = matched.filter((t) => ARMED_STATUSES.has(t.status)).sort(compareTriggerRoster);
  if (loopRow) armed.push(loopRow);
  if (armed.length > 0) return armed;
  const runOf = matched
    .filter((t) => isRunOf(t, conversationId, sessionId, agentTaskId))
    .sort((a, b) => (b.last_run_at ?? b.created_at) - (a.last_run_at ?? a.created_at))[0];
  return runOf ? [runOf] : [];
}

// The pills the collapsed set row draws: all of them up to MAX_PILLS, else
// the first few and a "+N", and the focused trigger always keeps its pill.
export function pillsShown(live: TaskRow[], focused: TaskRow | undefined): TaskRow[] {
  const shown = live.length > MAX_PILLS ? live.slice(0, MAX_PILLS - 1) : live;
  return focused && !shown.includes(focused) ? [...shown.slice(0, -1), focused] : shown;
}

// True when the viewed conversation is a spawned RUN of the trigger. An inject
// trigger's runs land in its own home, which is the trigger's home, not a run.
export function isRunOf(t: TaskRow, conversationId: string, sessionId?: string | null, agentTaskId?: string | null): boolean {
  return (
    t.originating_conversation_id !== conversationId &&
    ((!!agentTaskId && t._id === agentTaskId) ||
      t.last_run_conversation_id === conversationId ||
      (!!sessionId && t.last_run_session_uuid === sessionId))
  );
}

export type TriageNotePart = { text: string; strong?: boolean };

/** The triage-verb contract shown under an armed trigger's detail panel. */
export function triggerTriageNote(
  primary: Pick<TaskRow, "originating_conversation_id" | "created_by_conversation_id" | "target_conversation_id" | "schedule_type" | "wake_creator">,
  conversationId: string,
  isLoop: boolean,
  isRun: boolean,
): TriageNotePart[] {
  if (isLoop) {
    return [
      { text: "The agent set its own wakeup and controls this loop from inside the session — message it to steer or stop it. " },
      { text: "Stash", strong: true },
      { text: " keeps it looping quietly out of your queue; " },
      { text: "dismiss/kill", strong: true },
      { text: " tears the session — and its loop — down." },
    ];
  }
  if (primary.originating_conversation_id === conversationId) {
    return [
      { text: "Stash", strong: true },
      { text: " keeps this session running quietly — the trigger still fires here, out of your queue. " },
      { text: "Dismiss/kill", strong: true },
      { text: " retires the session and cancels this trigger." },
    ];
  }
  if (isRun) {
    return [
      { text: "Dismissing this run leaves the trigger armed — the next run replaces it. " },
      { text: "Cancel", strong: true },
      { text: " above stops future runs." },
    ];
  }
  if (isSpawnTriggerTask(primary)) {
    const lead = primary.created_by_conversation_id === conversationId
      ? `Each run starts in a fresh session and ${
          spawnWakesCreatorOnFinish(primary)
            ? "wakes this session when it finishes, fails, or asks for attention"
            : "only wakes this session if a run fails, ends without reporting, or asks for attention"
        }. `
      : primary.target_conversation_id === conversationId
        ? "Each run starts in a fresh session and posts its summary here without waking this session. "
        : "Each run starts in a fresh session. ";
    return [
      { text: `${lead}Dismissing or killing this session leaves the trigger armed — ` },
      { text: "Cancel", strong: true },
      { text: " above stops future runs." },
    ];
  }
  return [
    { text: "Stash", strong: true },
    { text: " keeps the target session running quietly. " },
    { text: "Dismiss/kill", strong: true },
    { text: " on it cancels this trigger." },
  ];
}
