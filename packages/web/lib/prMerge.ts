// Merging a pull request as every surface offers it: what holds it, how it can go in, and the review each press opens
// (consequential/prLedgers). The phone's merge press (mobile components/pr/PullActs) draws from here. Pure, relative
// imports only.
import type { SwitchLedger } from "../components/consequential/ConsequentialSwitch";
import { tActive } from "@codecast/shared/i18n";
import { isPrivateLink, type CodeChangeDecision } from "@codecast/shared/contracts/codeChange";
import { shipOption } from "@codecast/shared/contracts/shipAnswer";
import type { CodeChangeView } from "./changes/record";
import { attemptsOf } from "./changes/page";
import { decisionHref } from "./decisionLinks";
import { prAutoMergeLedger, prMergeLedger, prUpdateBranchLedger } from "../components/consequential/prLedgers";
import { mergeStateMeta } from "./prView";

export type MergeMethod = "squash" | "merge" | "rebase";
export const MERGE_METHODS: ReadonlyArray<{ key: MergeMethod; label: string; hint: string }> = [
  { key: "squash", label: "Squash and merge", hint: "One commit on the base branch" },
  { key: "merge", label: "Merge commit", hint: "Keep every commit, add a merge commit" },
  { key: "rebase", label: "Rebase and merge", hint: "Replay the commits on the base branch" },
];

/** What a pull request's row says of its merge; a field its feed leaves out is not known. */
export type MergePull = {
  _id: string;
  repository: string;
  number: number;
  title?: string;
  state: "open" | "closed" | "merged";
  draft?: boolean;
  head_ref?: string;
  base_ref?: string;
  head_sha?: string;
  checks_state?: string;
  mergeable?: boolean | null;
  mergeable_state?: string;
  behind_by?: number;
  auto_merge?: unknown;
  author_github_username?: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
};

/** GitHub's own answer for the account a merge would go out as (prCli.mergeAccess). */
export type MergeAccess = { held: boolean; can_bypass: boolean; merge_state: string; as?: string };

/** The row says protection may hold it, so GitHub is asked whether it does, and whether this account may pass it. */
export const maybeHeld = (pr: MergePull): boolean =>
  pr.state === "open" && !pr.draft && (pr.mergeable_state === "blocked" || behindBase(pr));
const behindBase = (pr: MergePull): boolean => pr.mergeable_state === "behind" || (pr.behind_by ?? 0) > 0;

export type MergeStands = { blocked: boolean; /** Why it cannot go in now, or what to know before it does. */ reason: string | null; behind: boolean; canBypass: boolean; auto: boolean };

export function mergeStands(pr: MergePull, access: MergeAccess | null): MergeStands {
  const blocked = access
    ? access.held || access.merge_state === "DIRTY"
    : pr.mergeable === false || pr.mergeable_state === "blocked" || pr.mergeable_state === "dirty";
  const reason = blocked ? mergeStateMeta(pr)?.label ?? "Blocked" : pr.checks_state === "pending" ? "Checks are still running" : null;
  return { blocked, reason, behind: behindBase(pr), canBypass: !!access?.held && access.can_bypass, auto: !!pr.auto_merge };
}

/** The card a merge waits at. `question` is null where the reader's rows name the card without it. `ships`: it is known to ask whether the change ships, which the server lets no merge around. */
export type MergeCard = { href: string; question: string | null; ships: boolean };

/** The open card the run shipping a change is paused at, or null: none, or one this reader may not open. */
export function mergeCardOf(change: Pick<CodeChangeView, "runs" | "decision">): MergeCard | null {
  const run = attemptsOf(change).speaks;
  const id = run?.status === "paused" ? run.gate_decision_id : undefined;
  if (!id || !["pending", "checking"].includes(run!.gate_decision_status ?? "pending")) return null;
  const said = change.decision;
  if (said && isPrivateLink(said)) return null;
  const card = (said as CodeChangeDecision | null | undefined)?._id === id ? (said as CodeChangeDecision) : null;
  return { href: decisionHref(card ?? { _id: id }), question: card?.question ?? null, ships: !!card?.options?.some((o) => shipOption(o)) };
}

export type MergePress = "merge" | "bypass" | "auto" | "update";

export type MergeHow = { method: MergeMethod; deleteBranch: boolean; access: MergeAccess | null; /** The card it waits at, and the way there. */ card?: MergeCard | null; open?: (card: MergeCard) => void };

/** The review one press opens. One the server would refuse for a card cannot be confirmed, and leads to that card. */
export function mergeReview(press: MergePress, pr: MergePull, how: MergeHow): SwitchLedger {
  const l = reviewOf(press, pr, how);
  const { card, open } = how;
  // Updating the branch merges nothing into the base.
  if (!card?.ships || !open || press === "update") return l;
  const waits = { k: tActive("Waits on"), v: card.question ?? tActive("Its card"), tone: "warn" as const, act: { label: tActive("Open the card"), press: () => open(card) } };
  return { ...l, rows: [waits, ...l.rows], blocked: tActive("Waits on its card") };
}

function reviewOf(press: MergePress, pr: MergePull, how: MergeHow): SwitchLedger {
  const base = pr.base_ref ?? "the base branch";
  const method = MERGE_METHODS.find((m) => m.key === how.method)!.label;
  const named = { title: pr.title ?? "", number: pr.number, base, headSha: pr.head_sha };
  if (press === "auto") return prAutoMergeLedger({ ...named, method, checks: pr.checks_state });
  if (press === "update") return prUpdateBranchLedger({ ...named, head: pr.head_ref, behindBy: pr.behind_by });
  const { blocked, reason } = mergeStands(pr, how.access);
  return prMergeLedger({
    ...named, head: pr.head_ref, method, deleteBranch: how.deleteBranch, files: pr.changed_files, additions: pr.additions, deletions: pr.deletions, checks: pr.checks_state,
    ...(blocked && reason ? { blockedBy: reason } : {}),
    ...(press === "bypass" ? { bypass: { skips: how.access?.merge_state === "BEHIND" ? "Up-to-date branch rule" : "Required checks and reviews", as: how.access?.as ?? "you" } } : {}),
  });
}
