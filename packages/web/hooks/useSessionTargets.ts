// Where a landed change is on each deploy target, and whether its deploy can be pressed from here: read by a run's card
// (components/ship/Journey SessionTargets) and a change's own page.
import { useMemo } from "react";
import { queueCommits } from "../lib/deploys/board";
import { commitMatches, type DeployFocus } from "../lib/deploys/focus";
import { deployBlock, type DeployBlock } from "../lib/deploys/pressBlock";
import { openTakes } from "../lib/deploys/spot";
import { sessionTargets, targetNow, type DeployTargetRow } from "../lib/deploys/targets";
import { targetsFromLine, withRunDeploys, type TargetState } from "../lib/ship/journey";
import type { StrictWorkspaceKey } from "../lib/workspaceScope";
import { useDeployPress } from "./useDeployPress";
import { useDeployTargets } from "./useSyncDeployTargets";

/** `row`: its target, where this viewer has it. `block`: why its deploy is not pressed here; null when it can be. `going`: the deploy on its way there. */
export type SessionTarget = TargetState & { row: DeployTargetRow | null; block: DeployBlock | null; going: string | null };

/** `workspace`: null reads nothing. `repository`: only its targets, for a change that names one. */
export function useSessionTargets({ workspace, repository, conversationId, line, known: reached, focus }: { workspace: StrictWorkspaceKey | null; repository?: string | null; conversationId: string; line?: string | null; known?: ReadonlyArray<TargetState>; focus?: DeployFocus | null }) {
  const { targets: all, deploys, productions, ready } = useDeployTargets(workspace, repository);
  // A personal workspace has nobody to send a deploy as.
  const teamId = workspace?.startsWith("team:") ? workspace.slice(5) : null;
  const targets = useMemo(() => (repository ? all.filter((t) => t.repository.toLowerCase() === repository.toLowerCase()) : all), [all, repository]);
  // What the store knows about the session's commits, then whatever else the Deploy stage's own line names.
  const mine = useMemo((): SessionTarget[] => {
    const where = (): TargetState[] => {
      // The landed commit's own reach is the answer: an open deploy is not proof it carries the change.
      if (reached) return withRunDeploys(reached, line);
      const known = sessionTargets(conversationId, targets, deploys);
      const named = [...known, ...targetsFromLine(line).filter((t) => !known.some((k) => k.name === t.name))];
      // A deploy going out takes the change only when it was cut at or after the change's commits: an open request with
      // no commit, or one older than the change, is not carrying it (a stale requested deploy once read "going out" forever).
      return named.map((t) => {
        const row = targets.find((x) => x.name === t.name);
        const open = t.state === "waiting" && row ? targetNow(row, deploys).open : null;
        const queue = row ? queueCommits(row.queue.groups) : [];
        const change = queue.filter((c) => (focus ? commitMatches(c, focus) : c.session?.conversation_id === conversationId));
        return open && openTakes(open, queue, change) ? { ...t, state: "deploying" as const, deploy: open.short_id || null, at: open.created_at } : t;
      });
    };
    return where().map((t) => {
      const row = targets.find((x) => x.name === t.name) ?? null;
      return { ...t, row, block: deployBlock(t.state, row, deploys) ?? (teamId ? null : "rights"), going: (row && targetNow(row, deploys).open?.short_id) || null };
    });
  }, [conversationId, targets, deploys, line, reached, focus, teamId]);
  const press = useDeployPress(teamId, deploys, productions);
  return { mine, press, targets, deploys, ready: ready || !workspace };
}
