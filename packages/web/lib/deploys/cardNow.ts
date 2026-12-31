// A Shipping card and its change's lifecycle (docs/architecture/changes.md CH4, deploys.md DP21). The lifecycle is the
// word every surface gives a change; the column's own status also knows what only it reads: signs of life, account limits,
// and the merge queue. Where the two agree on whose turn it is the lifecycle speaks. Where the column knows better its
// word stands alone, so one card never says two things. Pure.
import type { Lifecycle } from "@codecast/shared/changeLifecycle";
import type { OpenPr } from "./board";
import type { ChangeKind, ChangeStatus } from "./status";

type Now = Lifecycle["now"];
const AGREES: Partial<Record<ChangeKind, (n: Now) => boolean>> = {
  moving: (n) => n.tone === "yellow" || n.tone === "orange" || n.tone === "green",
  person: (n) => n.state === "you" || n.state === "waiting",
  // A stop somebody has is no failure to act on, and is a stop all the same.
  failed: (n) => n.tone === "red" || n.word === "stopped",
  held: (n) => n.state === "stopped" || n.state === "waiting",
  line: (n) => n.stage === "land" && n.state === "waiting",
};

/** Whether the lifecycle's word is true of a run's card: never for one that stalled, hit a limit, or has no sign either way. */
export const lifecycleSpeaks = (status: Pick<ChangeStatus, "kind">, lifecycle: Lifecycle): boolean => AGREES[status.kind]?.(lifecycle.now) ?? false;

/** Who acts next on an open pull request and what happens then, from the same now its track draws; null where that names no next step. */
export function pullNext({ now: n }: Lifecycle, pr: Pick<OpenPr, "draft" | "author_github_username">): Pick<ChangeStatus, "next" | "owner"> | null {
  const by: ChangeStatus["owner"] = pr.author_github_username ? { kind: "name", name: pr.author_github_username } : null;
  if (n.state === "failed" || n.state === "back") return { next: "Its author fixes it and pushes again", owner: by };
  if (n.stage === "land") {
    if (n.state === "you") return { next: "Someone merges it", owner: by };
    if (n.state === "active") return { next: "GitHub merges it by itself", owner: null };
  }
  if (n.stage === "check") {
    if (n.state === "waiting" && pr.draft) return { next: "Goes on once its author marks it ready", owner: by };
    if (n.state === "active") return { next: "Needs a review and a merge after CI", owner: null };
    if (n.state === "you") return { next: "Someone reviews it", owner: null };
  }
  return null;
}
