import type { OpenTaskKind } from "@codecast/shared/contracts";

// A background Agent's id follows its launch notice; its completion is a
// task-notification under that id, like the others. A SendMessage that
// resumes a stopped agent answers `{"success":true,"message":"Resuming agent
// …","resumedAgentId":"<id>"`, and the resumed run notifies under that id too.
const OPEN_TASK_START_RE = /^\s*(?:Command running in background with ID: ([A-Za-z0-9_-]+)|Command did not complete within its \d+s timeout and was moved to the background \(ID: ([A-Za-z0-9_-]+)\)|Monitor started \(task ([A-Za-z0-9_-]+)|Workflow launched in background\. Task ID: ([A-Za-z0-9_-]+)|Async agent launched successfully\.[\s\S]{0,400}?\bagentId: ([A-Za-z0-9_-]+)|\{"success":true,"message":"Resuming agent [^"]*","resumedAgentId":"([A-Za-z0-9_-]+)")/;
/**
 * The task a tool result started, or undefined. `toolUseResult` is the row's own field, passed when the row holds one
 * tool result: Claude Code names a Bash command's task there however the notice reads. A command moved to the
 * background after it printed carries its notice after that output, in wordings that change, so the text alone missed
 * it, and the daemon parked landing drivers with their `line land` still running (ct-116130).
 */
export function openTaskStart(text: string, toolUseResult?: unknown): { id: string; kind: OpenTaskKind } | undefined {
  const bash = toolUseResult && typeof toolUseResult === "object" ? toolUseResult as { backgroundTaskId?: unknown; timedOutAfterMs?: unknown; backgroundedToDeliverMessage?: unknown } : undefined;
  if (typeof bash?.backgroundTaskId === "string" && bash.backgroundTaskId) {
    return { id: bash.backgroundTaskId, kind: bash.timedOutAfterMs || bash.backgroundedToDeliverMessage ? "promoted" : "background" };
  }
  const m = text.match(OPEN_TASK_START_RE);
  if (!m) return undefined;
  if (m[1]) return { id: m[1], kind: "background" };
  if (m[2]) return { id: m[2], kind: "promoted" };
  if (m[3]) return { id: m[3], kind: "monitor" };
  if (m[4]) return { id: m[4], kind: "workflow" };
  return { id: m[5] ?? m[6], kind: "agent" };
}
