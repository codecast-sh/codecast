// New session on a priority, on web: the docked new-session composer,
// prefilled with shared/contracts/priorityNewSession's prompt and filed under the priority
// at creation, so the page stays usable beside it. It opens in the priority's
// own folder, else one whose rule keeps the session in the priority's team, as
// a compose link to the priority does (lib/priorityStartFolder). The phone opens its own composer
// with the same prompt and start.
// And Start orchestrator, its goal line's: the same composer, empty, whose
// first message starts the session that runs the priority.
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { useInboxStore } from "../store/inboxStore";
import { newSessionPrompt } from "@codecast/shared/contracts/priorityNewSession";
import { PRIORITY_SESSION_MODEL } from "@codecast/shared/contracts/prioritySessionBrief";
import { startFolderInStore } from "./priorityStartFolder";

export function openPrioritySession(row: Pick<PriorityRow, "short_id">) {
  const st = useInboxStore.getState();
  const folder = startFolderInStore(st, row.short_id);
  st.openCompose(newSessionPrompt(row), {
    ...(folder ? { projectPath: folder.path, gitRoot: folder.path } : {}),
    start: { priority: row.short_id },
  }, { dock: true });
}

/** Nothing starts until the first message is sent; the model is stamped so the session reads as what the server starts. */
export function openOrchestratorStart(row: Pick<PriorityRow, "short_id">) {
  useInboxStore.getState().openCompose(undefined, {
    agentType: "claude_code",
    launch: { model: PRIORITY_SESSION_MODEL },
    start: { priority: row.short_id, orchestrator: true },
  }, { dock: true });
}
