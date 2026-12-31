// A spawned trigger run's session, registered with the server before its agent starts.
//
// The run's own `cast` commands name it by the session uuid the scheduler assigned. The row for that uuid used to
// appear only when the daemon synced the run's transcript, which took over four minutes on a loaded Mac, so a run's
// `cast send` to the session that armed it was refused with "Sender session not found" for most of its life
// (ct-116046). The transcript sync still creates the row when this could not, and finds this one when it did.
import type { Config } from "./config/types.js";
import { whenVaultSettled } from "./knownValueRedaction.js";
import { isSessionRefusal } from "./retryQueue.js";
import { launchScopeRefusal, markLaunched } from "./syncScope.js";
import type { CreateConversationParams, SyncService } from "./syncService.js";
import { generateTitleFromMessage } from "./workers/ingestMetadata.js";

export interface TriggerRunRegistration {
  taskId: string;
  sessionId: string;
  cwd: string;
  prompt: string;
  /** A Codex run under a profile: the profile and model its thread started under (its session is the thread, not a Claude uuid). */
  codex?: { profile: string; model?: string };
}

/** Creates the run's row and returns its id, or nothing when it may not have one. Throws when the server did not answer. */
export type RegisterTriggerRun = (run: TriggerRunRegistration) => Promise<string | undefined>;

/** What parser.detectCliFlags reads back from the transcript of a run `buildRunLaunch` starts. */
const RUN_CLI_FLAGS = "--dangerously-skip-permissions --print";

export function triggerRunRegistrar(deps: {
  syncService: Pick<SyncService, "createConversation">;
  config: () => Config;
  gitInfo: (cwd: string) => Promise<CreateConversationParams["gitInfo"]>;
  log: (msg: string) => void;
}): RegisterTriggerRun {
  return async ({ taskId, sessionId, cwd, prompt, codex }) => {
    const config = deps.config();
    if (!config.user_id) return undefined;
    const refusal = launchScopeRefusal(cwd, config);
    if (refusal) {
      deps.log(`Not registering run ${sessionId.slice(0, 8)}: ${refusal}`);
      return undefined;
    }
    // Codecast started it, so its transcript syncs whatever folders are selected, like any other launch.
    markLaunched({ sessionId });
    await whenVaultSettled(); // before the working tree is read below
    try {
      return await deps.syncService.createConversation({
        userId: config.user_id,
        teamId: config.team_id,
        sessionId,
        agentType: codex ? "codex" : "claude_code",
        projectPath: cwd,
        title: generateTitleFromMessage(prompt),
        startedAt: Date.now(),
        // The repository decides who may see the session, so the row is never created without it.
        gitInfo: await deps.gitInfo(cwd),
        cliFlags: codex ? undefined : RUN_CLI_FLAGS,
        codexProfile: codex?.profile,
        codexProfileModel: codex?.model,
        runsInParent: false,
        agentTaskId: taskId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isSessionRefusal(msg)) throw err;
      deps.log(`Not registering run ${sessionId.slice(0, 8)}: ${msg}`);
      return undefined;
    }
  };
}
