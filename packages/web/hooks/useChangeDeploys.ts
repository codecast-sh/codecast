// The deploy targets a change's own page needs beyond its reach (docs/architecture/changes.md CH12): whose press sends
// each one when a deploy is held, and the commit on main whose CI is red when that is what it waits for. Read only then.
import { useMemo } from "react";
import { changeStageOfNode, type LifecycleNow } from "@codecast/shared/changeLifecycle";
import { seen } from "../lib/changes/page";
import type { CodeChangeView } from "../lib/changes/record";
import { commitCiHref } from "../lib/ci/commitCi";
import { deploysFocusHref, type DeployFocus } from "../lib/deploys/focus";
import { reachTargets } from "../lib/ship/sessionShip";
import type { StrictWorkspaceKey } from "../lib/workspaceScope";
import type { ChangeRunRead } from "./useChangeRun";
import { useSessionTargets, type SessionTarget } from "./useSessionTargets";

export type ChangeDeploys = {
  /** Each target of a held deploy, and why its press is not here. Empty unless a press is what the change waits for. */
  held: SessionTarget[];
  press: ReturnType<typeof useSessionTargets>["press"];
  /** The held deploy on the Deploys page, once it is known that nothing here can send it. */
  elsewhere: string | null;
  /** The red commit's CI, when main is what it waits for and that commit is known. */
  redMain: { sha: string; href: string } | null;
};

export function useChangeDeploys(change: CodeChangeView, now: LifecycleNow | null, steps: ChangeRunRead["steps"]): ChangeDeploys {
  const presses = now?.action === "press_deploy";
  const red = now?.action === "main_run";
  const { repository, landed_sha: sha, reach, workspace } = change;
  const known = useMemo(() => (reach?.targets.length ? reachTargets(reach) : undefined), [reach]);
  const focus = useMemo<DeployFocus | null>(() => (sha ? { kind: "sha", sha } : null), [sha]);
  const line = steps.filter((s) => changeStageOfNode(s.id, s.label) === "deploy").at(-1)?.result ?? null;
  const { mine, press, targets, ready } = useSessionTargets({ workspace: presses || red ? (workspace as StrictWorkspaceKey) : null, repository, conversationId: seen(change.writer)?.conversation_id ?? "", line, known, focus });
  const elsewhere = presses && ready && !mine.some((t) => !t.block)
    ? deploysFocusHref({ ...(workspace.startsWith("team:") ? { team: workspace.slice(5) } : {}), target: mine.find((t) => t.state === "waiting")?.name ?? null, focus })
    : null;
  const at = red ? targets.find((t) => t.queue.head_ci === "failed" && t.queue.head_sha) : undefined;
  return {
    held: presses ? mine : [],
    press,
    elsewhere,
    redMain: at && repository ? { sha: at.queue.head_sha!, href: commitCiHref(repository, at.queue.head_sha!) } : null,
  };
}
