// Start a request over in a fresh session (ct-110975): one confirm, then a new
// session in the same folder, on the same agent and model, gets the prompt
// word for word, and the old session is killed (its conversation stays). It
// rides the one spawn route (lib/spawnSession) and the one kill route (the
// surface's onKill, else animatedHideSessions), so nothing here creates, sends
// or kills a second way.
import { useInboxStore, type InboxSession } from "../../store/inboxStore";
import { spawnSessionWithPrompt } from "../../lib/spawnSession";
import { isSessionKilled } from "../../lib/sessionRetirement";
import { animatedHideSessions } from "../../store/undoActions";
import type { SwitchLedger } from "./ConsequentialSwitch";
import { killReviewOf } from "./killReview";
import type { TaskRow } from "../triggerTasks";

const preview = (s: string) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/** The confirm: what starts, what it is sent, and what happens to the old session. `prompt` null = still reading it. */
export function startOverLedger(session: InboxSession, prompt: string | null): SwitchLedger {
  const killed = isSessionKilled(session);
  const cutOff = !killed
    ? (killReviewOf([session], Object.values(useInboxStore.getState().agentTasks ?? {}) as TaskRow[])?.rows ?? []).filter((r) => r.k !== "To undo")
    : [];
  const agent = (session.agent_type ?? "claude_code").replace(/_/g, " ");
  return {
    name: "Start over",
    subject: session.title || "Untitled session",
    shift: null,
    figures: [{ value: "1", label: "new session starts" }],
    rows: [
      { k: "Folder", v: session.project_path || session.git_root || "Default folder" },
      { k: "Agent", v: session.model ? `${agent} · ${session.model}` : agent },
      { k: "Sends", v: prompt === null ? "Reading the first message…" : preview(prompt) },
      killed
        ? { k: "This session", v: "Already killed" }
        : { k: "This session", v: "Killed · its conversation stays", tone: "warn" as const },
      ...cutOff,
    ],
    confirm: "Start over",
    keep: "Cancel",
    ...(prompt === null ? { blocked: "Reading the first message" } : prompt === "" ? { blocked: "No prompt to send" } : {}),
  };
}

/** Starts the new session with `prompt`, opens it, and kills the old one unless it already is. */
export function startOver(session: InboxSession, prompt: string, onKill?: () => void) {
  const store = useInboxStore.getState();
  const { stubId } = spawnSessionWithPrompt({
    prompt,
    agentType: session.agent_type,
    projectPath: session.project_path || session.git_root || undefined,
    model: session.model ?? undefined,
    failureLabel: "Failed to start the session over",
  });
  store.navigateToSession(stubId, "gesture");
  if (isSessionKilled(session)) return;
  if (onKill) onKill();
  else void animatedHideSessions([session._id], "kill");
}
