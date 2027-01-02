import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAction, useMutation } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { toast } from "sonner";
import {
  Check,
  ChevronDown,
  CircleDot,
  GitBranch,
  GitMerge,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Radio,
  RotateCcw,
  Send,
  ShieldOff,
  UserPlus,
  XCircle,
} from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { KeyCap, MenuKeyCaps } from "../KeyboardShortcutsHelp";
import { formatAcceleratorParts, withShortcut } from "../../shortcuts";
import { ConfirmButton } from "../integrations/parts";
import { GithubConnectControl } from "../settings/GithubAccess";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useMergeAccess } from "../../hooks/useMergeAccess";
import { useMergeCard } from "../../hooks/useMergeCard";
import { isAgentDrivenTab } from "../../lib/desktopHandoff";
import { ChangeReads } from "../changes/ChangeReads";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { CodeMenuItem, CodeShareItems } from "../menus/CodeShareItems";
import { copyText } from "../../lib/copyText";
import { cn, sharePageUrl } from "../../lib/utils";
import { buttonVariants } from "../ui/button";
import { useInboxStore } from "../../store/inboxStore";
import { tActive } from "@codecast/shared/i18n";
import { deliveredOutcome, describeSendOutcome, failedOutcome, type SendOutcome } from "@codecast/shared/comments";
import { accentVar } from "../../lib/externalEvents";
import { MERGE_METHODS, mergeReview, mergeStands, type MergeCard, type MergeMethod, type MergePress } from "../../lib/prMerge";
import { notePlace, prStateKey, type CodeCommentRow } from "../../lib/prView";
import { prPageHref, toStandaloneHref } from "../../lib/repoView";
import { useRepoFamily, useRepoLocation } from "../repo/useRepoFamily";

// The verbs of a pull request, in codecast, reaching GitHub. Every one calls
// the same server function `cast pr` calls (prCli), so the page and the CLI
// cannot drift. A refusal comes back in GitHub's own words and is shown as is.

const api = _api as any;

type Verdict = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

const VERDICTS: { key: Verdict; label: string; hint: string; icon: typeof Check; accent: string }[] = [
  { key: "COMMENT", label: "Comment", hint: "Feedback without a verdict", icon: MessageSquare, accent: "blue" },
  { key: "APPROVE", label: "Approve", hint: "Good to merge", icon: Check, accent: "green" },
  { key: "REQUEST_CHANGES", label: "Request changes", hint: "Must change before it lands", icon: XCircle, accent: "red" },
];

/** The submit button says what it will do. */
const SUBMIT_LABEL: Record<Verdict, string> = {
  COMMENT: "Submit review",
  APPROVE: "Approve",
  REQUEST_CHANGES: "Request changes",
};

/** What the server answered, or why it refused, as one toast. `way`: where a refusal leads. */
function report(result: any, done: string, way?: { label: string; onClick: () => void } | null): boolean {
  if (result?.error) {
    toast.error(result.error, way ? { action: way } : undefined);
    return false;
  }
  toast.success(done);
  return true;
}

/**
 * The review: what is waiting, the verdict, the summary, and where it goes.
 * "Submit" sends one GitHub review under the reader's own account. "Send to
 * session" hands the same notes to the shepherd as one message and keeps them
 * pending, so the agent can act first and GitHub can hear later.
 */
export function ReviewMenu({
  pr,
  notes,
  authorLogin,
  onNavigate,
  open,
  onOpenChange,
  sessionChoices = [],
  openThreads = 0,
  onWalk,
  placement = "header",
}: {
  pr: any;
  notes: CodeCommentRow[];
  authorLogin?: string;
  onNavigate: (note: CodeCommentRow) => void;
  /** Owned by the page, so a key can open it. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Sessions the notes can go to when no shepherd is bound. */
  sessionChoices?: { id: string; title: string }[];
  /** Open threads on the pull request, and the jump to the first: where a review starts. */
  openThreads?: number;
  onWalk?: () => void;
  /** "bar" is the review bar pinned to the bottom of the page: a plain
   *  button that opens the review upward, above itself. */
  placement?: "header" | "bar";
}) {
  const submit = useAction(api.reviews.submitPending);
  const hand = useMutation(api.reviews.handPendingToSession);
  const discard = useMutation(api.codeComments.discardPendingReview);
  const setOpen = onOpenChange;
  const [verdict, setVerdict] = useState<Verdict>("COMMENT");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState<"submit" | "hand" | null>(null);
  // Why the last submit was refused for want of GitHub access: the person acts on it right here.
  const [githubGap, setGithubGap] = useState<"link" | "connect" | null>(null);
  const { user: me } = useCurrentUser();
  const [picking, setPicking] = useState(false);
  // Send and resolve: the notes leave the review once the session has them.
  const [resolveOnSend, setResolveOnSend] = useState(false);
  // A hand-off that did not fully land stays on screen with a retry; the
  // notes are still in the review either way.
  const [handResult, setHandResult] = useState<{ outcome: SendOutcome; ref?: string; to?: string } | null>(null);
  const shepherd = pr.shepherd_conversation_id as string | undefined;

  const own = authorLogin && pr.author_github_username?.toLowerCase() === authorLogin.toLowerCase();
  const openPr = pr.state === "open";
  const count = notes.length;

  const settle = (outcome: SendOutcome, ref?: string, to?: string) => {
    if (outcome.kind === "failed" || outcome.kind === "resolve_failed") {
      setHandResult({ outcome, ref, to });
      return;
    }
    toast.success(describeSendOutcome(outcome, { to }));
    setHandResult(null);
    setPicking(false);
    setOpen(false);
  };

  const handOff = async (conversationRef?: string) => {
    setBusy("hand");
    try {
      // `resolve` goes only when chosen, so a plain send still works against
      // a backend that predates it.
      const result = await hand({ pull_request_id: pr._id, conversation_ref: conversationRef, ...(resolveOnSend ? { resolve: true } : {}) });
      const outcome: SendOutcome = result?.outcome ?? deliveredOutcome(notes.map((n) => String(n._id)), null);
      settle(outcome, conversationRef, result?.short_id);
    } catch (e: any) {
      settle(failedOutcome(e?.message ?? e), conversationRef);
    } finally {
      setBusy(null);
    }
  };

  // The send landed and some notes stayed open: resolve just those, through
  // the store action that owns code comment resolves (it paints at once and
  // rolls back if the server refuses).
  const retryResolve = (outcome: Extract<SendOutcome, { kind: "resolve_failed" }>, to?: string) => {
    useInboxStore.getState().resolveCodeCommentThread(outcome.open_ids, true);
    settle(deliveredOutcome(outcome.sent_ids, outcome.waiting, { open_ids: [] }), undefined, to);
  };

  const retry = () => {
    if (!handResult) return;
    const { outcome, ref, to } = handResult;
    if (outcome.kind === "resolve_failed") retryResolve(outcome, to);
    else void handOff(ref);
  };

  const run = async (kind: "submit" | "hand", conversationRef?: string) => {
    if (kind === "hand") return handOff(conversationRef);
    setBusy(kind);
    try {
      const result = await submit({ pull_request_id: pr._id, event: verdict, body: body.trim() || undefined });
      const withNotes = count ? ` with ${count} ${count === 1 ? "note" : "notes"}` : "";
      const delivered = result?.delivered_to;
      const toSession = delivered?.short_id ? `, delivered to session ${delivered.short_id}` : "";
      setGithubGap(result?.github_gap ?? null);
      if (report(result, `Review sent${withNotes}${toSession}`)) {
        // GitHub has the review; a session that could not take it is worth saying.
        if (delivered?.outcome?.kind === "failed") toast.warning(`The session did not get it: ${delivered.outcome.reason}`);
        setBody("");
        setOpen(false);
      }
    } catch (e: any) {
      toast.error(e?.message ?? "Something refused");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {placement === "bar" ? (
          <button
            type="button"
            className="pr-verb inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] font-medium transition-colors"
            title={withShortcut("Choose a verdict and send your notes", "pr.review")}
          >
            <Send className="w-3.5 h-3.5" />
            Finish review
            <MenuKeyCaps action="pr.review" className="contents" />
          </button>
        ) : (
          <button
            type="button"
            className={`pr-verb inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium transition-colors ${count ? "" : "opacity-90"}`}
            title={withShortcut(count ? `${count} ${count === 1 ? "note" : "notes"} waiting in your review` : "Review this pull request", "pr.review")}
          >
            <CircleDot className="w-3.5 h-3.5" />
            {count ? `Review · ${count}` : "Review"}
            <ChevronDown className="w-3 h-3 opacity-70" />
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side={placement === "bar" ? "top" : "bottom"}
        sideOffset={8}
        className="w-[480px] p-0 overflow-hidden bg-sol-bg border-sol-border"
      >
        {/* What is waiting: the notes, each a way back to its line. */}
        <div className="px-4 pt-3.5 pb-3 border-b border-sol-border/50">
          <div className="flex items-baseline gap-2">
            <h3 className="text-[13px] font-medium text-sol-text">{count ? "Finish your review" : "Review"}</h3>
            {count > 0 && (
              <span className="ml-auto text-meta text-sol-text-dim tabular-nums">
                {count} {count === 1 ? "note" : "notes"}
              </span>
            )}
          </div>
          {count === 0 ? (
            <div className="mt-1.5 space-y-2">
              <p className="text-[12px] text-sol-text-muted leading-relaxed">
                No notes yet. In Files, hover a line and press <span className="font-mono text-sol-blue">+</span> to write one, or give a verdict on its own.
              </p>
              {!!openThreads && onWalk && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-full bg-sol-cyan/10 px-2.5 py-1 text-meta text-sol-cyan hover:bg-sol-cyan/20 transition-colors"
                  onClick={() => { setOpen(false); onWalk(); }}
                >
                  Start with the {openThreads} open {openThreads === 1 ? "thread" : "threads"}
                  <MenuKeyCaps action="pr.nextThread" className="contents" />
                </button>
              )}
            </div>
          ) : (
            <ul className="mt-2 -mx-1.5 max-h-60 overflow-y-auto">
              {notes.map((note) => (
                <li key={note._id}>
                  <button
                    type="button"
                    className="w-full text-left flex items-baseline gap-2.5 rounded-md px-1.5 py-1 hover:bg-sol-bg-alt/60 transition-colors"
                    onClick={() => { setOpen(false); onNavigate(note); }}
                    title="Show this note on its line"
                  >
                    <span className="font-mono text-meta text-sol-text-dim shrink-0">{notePlace(note)}</span>
                    <span className="text-[12px] text-sol-text truncate">{note.content}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* What to tell the author comes first and gets the room; the
            verdict is a small choice beside the send. */}
        <div className="px-4 pt-3 pb-3 space-y-2.5">
          <textarea
            autoFocus
            value={body}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && openPr && busy === null) {
                e.preventDefault();
                run("submit");
              }
            }}
            rows={6}
            placeholder={count ? "Anything else for the author?" : "Leave a review comment"}
            className="w-full resize-y min-h-[8rem] rounded-lg border border-sol-border/70 bg-sol-bg-alt/40 px-3 py-2.5 text-[13px] leading-relaxed text-sol-text placeholder:text-sol-text-dim focus:border-sol-cyan focus:outline-none"
          />
          <div className="flex items-center gap-1" role="radiogroup" aria-label="Verdict">
            {VERDICTS.map(({ key, label, hint, icon: Icon, accent }) => {
              const disabled = key !== "COMMENT" && !!own;
              const active = verdict === key;
              const color = accentVar(accent as any);
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  title={disabled ? "It is your pull request: GitHub takes a comment from you, not a verdict" : hint}
                  onClick={() => setVerdict(key)}
                  className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-meta font-medium transition-colors disabled:opacity-35 ${
                    active ? "" : "border-sol-border/60 text-sol-text-muted hover:text-sol-text hover:border-sol-border"
                  }`}
                  style={active ? { color, borderColor: color, background: `color-mix(in srgb, ${color} 12%, transparent)` } : undefined}
                >
                  <Icon className="w-3 h-3" />
                  {label}
                </button>
              );
            })}
          </div>
          {picking && !shepherd && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-meta text-sol-text-dim">Send the notes to</span>
              {sessionChoices.map((session) => (
                <button
                  key={session.id}
                  type="button"
                  disabled={busy !== null}
                  onClick={() => run("hand", session.id)}
                  className="rounded-full border border-sol-border/50 px-2 py-0.5 text-meta text-sol-text-muted hover:text-sol-cyan hover:border-sol-cyan/40 transition-colors max-w-[220px] truncate"
                >
                  {session.title}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="px-4 py-2.5 border-t border-sol-border/50 bg-sol-bg-alt/30">
          {handResult && (
            <div className="mb-2 flex items-center gap-2 text-meta text-sol-red" data-pr-hand-outcome={handResult.outcome.kind}>
              <span className="min-w-0 flex-1 truncate" title={describeSendOutcome(handResult.outcome, { to: handResult.to })}>
                {describeSendOutcome(handResult.outcome, { to: handResult.to })}
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={retry}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-sol-red/40 px-2 py-0.5 text-sol-red hover:bg-sol-red/10 disabled:opacity-50 transition-colors"
                data-pr-hand-retry
              >
                <RotateCcw className="w-3 h-3" />
                {handResult.outcome.kind === "resolve_failed" ? "Resolve again" : "Retry"}
              </button>
            </div>
          )}
          <div className="flex items-center gap-3">
            {count > 0 && (
              <ConfirmButton
                label="Discard"
                question={`${count} ${count === 1 ? "note is" : "notes are"} thrown away.`}
                onConfirm={() => {
                  void discard({ pull_request_id: pr._id }).then(() => toast.success("Notes discarded"));
                }}
              />
            )}
            {count > 0 && (shepherd || sessionChoices.length > 0) && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => (shepherd ? run("hand") : setPicking((v) => !v))}
                className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] text-sol-text-muted hover:text-sol-text transition-colors"
                title={shepherd ? "The agent session watching this pull request gets the notes as one message; nothing goes to GitHub, and the notes stay here" : "Pick a linked session to send the notes to; nothing goes to GitHub"}
              >
                <Radio className="w-3.5 h-3.5" />
                {busy === "hand" ? "Sending" : "Send to session"}
              </button>
            )}
            {count > 0 && (shepherd || sessionChoices.length > 0) && (
              <button
                type="button"
                role="switch"
                aria-checked={resolveOnSend}
                onClick={() => setResolveOnSend((v) => !v)}
                className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-meta transition-colors ${
                  resolveOnSend ? "border-sol-cyan/50 text-sol-cyan bg-sol-cyan/10" : "border-sol-border/60 text-sol-text-dim hover:text-sol-text"
                }`}
                title="Resolve the notes once the session has them: they leave your review and never go to GitHub"
                data-pr-hand-resolve
              >
                {resolveOnSend ? <Check className="w-3 h-3" /> : <span className="w-3" />}
                and resolve
              </button>
            )}
            <button
              type="button"
              disabled={!openPr || busy !== null}
              onClick={() => run("submit")}
              className="ml-auto inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-[12px] font-medium text-sol-bg transition-opacity hover:opacity-90 disabled:opacity-40"
              style={{ background: accentVar((VERDICTS.find((v) => v.key === verdict)?.accent ?? "blue") as any) }}
              title={
                !openPr ? "Only an open pull request takes a review"
                : "One review on GitHub, under your account, with your notes on their lines"
              }
            >
              <Send className="w-3.5 h-3.5" />
              {busy === "submit" ? "Sending" : SUBMIT_LABEL[verdict]}
              {openPr && formatAcceleratorParts("meta+enter").map((part) => <KeyCap key={part} size="xs">{part}</KeyCap>)}
            </button>
          </div>
          {githubGap && (
            <div className="mt-2 flex items-center justify-end gap-2" data-pr-github-gap={githubGap}>
              <GithubConnectControl user={me} need="repo" returnTo="/settings/accounts" label="Allow repo access" />
            </div>
          )}
          {!openPr && (
            <p className="mt-1.5 text-meta text-sol-text-dim">
              This pull request is {pr.state === "merged" ? "merged" : "closed"}, so GitHub takes no more reviews.
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Merge: the method is remembered on this device; the branch goes by default.
 *  Every press is pinned to the head on screen, so GitHub refuses it if the
 *  branch moved since (an agent pushing while the person reads). */
/** `primary`: the page's one filled button, where merging is what its page is waiting for (a change's head). */
export function MergeMenu({ pr, primary = false }: { pr: any; primary?: boolean }) {
  const merge = useAction(api.prCli.merge);
  const autoMerge = useAction(api.prCli.autoMerge);
  const updateBranch = useAction(api.prCli.updateBranch);
  // The method and the branch choice follow the person, through the same
  // synced preference bag as every other reading habit.
  const method: MergeMethod = useInboxStore((s) => s.clientState.ui?.pr_merge_method) ?? "squash";
  const deleteBranch = useInboxStore((s) => s.clientState.ui?.pr_delete_branch) ?? true;
  const setMethod = (next: MergeMethod) => useInboxStore.getState().updateClientUI({ pr_merge_method: next });
  const setDeleteBranch = (next: boolean) => useInboxStore.getState().updateClientUI({ pr_delete_branch: next });
  const [busy, setBusy] = useState(false);
  const [reviewing, setReviewing] = useState<MergePress | null>(null);

  // Only someone GitHub answers yes for is offered the bypass (hooks/useMergeAccess).
  const access = useMergeAccess(pr);
  // The card its run asks a person at holds every merge: the review and a refusal both lead there.
  const router = useRouter();
  const { card, reads } = useMergeCard(pr);
  const waits = useRef(card);
  waits.current = card;
  const open = (c: MergeCard) => { setReviewing(null); router.push(c.href); };
  const way = () => { const c = waits.current; return c && { label: tActive("Open the card"), onClick: () => open(c) }; };
  if (prStateKey(pr) !== "open") return null;
  const { blocked, reason, behind, canBypass, auto: autoOn } = mergeStands(pr, access);
  const methodLabel = MERGE_METHODS.find((m) => m.key === method)!.label;
  const target = { repository: pr.repository, number: pr.number, expected_head_sha: pr.head_sha };

  // A merge lands on the base branch and is undone only by a revert: every path to it opens the review first.
  const ask = () => setReviewing("merge");
  const act = async (fn: () => Promise<any>, done: (result: any) => string) => {
    setReviewing(null);
    setBusy(true);
    try {
      const result = await fn();
      report(result, done(result), way());
    } catch (e: any) {
      toast.error(e?.message ?? "Refused");
    } finally {
      setBusy(false);
    }
  };
  // A merge pressed in a tab an agent drives answers no card of its run's (convex prCli pressedByPerson).
  const tab = () => (isAgentDrivenTab() ? { agent_tab: true } : {});
  const go = {
    merge: () => act(() => merge({ ...target, ...tab(), method, delete_branch: deleteBranch }), (r) => (r?.branch_deleted ? `Merged, ${pr.head_ref} deleted` : "Merged")),
    bypass: () => act(() => merge({ ...target, ...tab(), method, delete_branch: deleteBranch, bypass: true }), (r) => (r?.branch_deleted ? `Merged past protection, ${pr.head_ref} deleted` : "Merged past protection")),
    auto: () => act(() => autoMerge({ ...target, ...tab(), enabled: true, method }), () => "Auto-merge on"),
    update: () => act(() => updateBranch(target), () => `Merged ${pr.base_ref ?? "the base branch"} into ${pr.head_ref ?? "the branch"}`),
  };
  return (
    <span className={primary ? "inline-flex items-stretch gap-px" : "inline-flex items-stretch rounded-full overflow-hidden border"} style={primary ? undefined : { borderColor: "color-mix(in srgb, var(--sol-violet) 40%, transparent)" }}>
      <button
        type="button"
        disabled={busy || blocked}
        onClick={ask}
        aria-haspopup="dialog"
        data-pr-merge
        title={reason ?? `${methodLabel}${deleteBranch ? ", then delete the branch" : ""}`}
        className={primary ? cn(buttonVariants({ variant: "primary", size: "sm" }), "gap-1.5 rounded-r-none") : "inline-flex items-center gap-1.5 px-3 py-1 text-[12px] font-medium text-sol-violet hover:bg-sol-violet/10 disabled:opacity-50 transition-colors"}
      >
        <GitMerge className="w-3.5 h-3.5" />
        {busy ? "Working" : "Merge"}
        {autoOn && <span className={primary ? "text-meta opacity-80" : "rounded-full bg-sol-violet/15 px-1.5 text-meta"} title={`GitHub merges it once checks pass${pr.auto_merge.enabled_by ? `, set by ${pr.auto_merge.enabled_by}` : ""}`}>auto</span>}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={primary ? cn(buttonVariants({ variant: "primary", size: "sm" }), "rounded-l-none px-1.5") : "px-1.5 border-l text-sol-violet hover:bg-sol-violet/10 transition-colors"} style={primary ? undefined : { borderColor: "color-mix(in srgb, var(--sol-violet) 30%, transparent)" }} aria-label="Merge options">
            <ChevronDown className="w-3 h-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64 bg-sol-bg border-sol-border">
          {MERGE_METHODS.map((m) => (
            <DropdownMenuItem
              key={m.key}
              className="flex flex-col items-start gap-0 cursor-pointer"
              onClick={() => setMethod(m.key)}
            >
              <span className="flex items-center gap-2 text-[12px] text-sol-text">
                {method === m.key ? <Check className="w-3 h-3 text-sol-cyan" /> : <span className="w-3" />}
                {m.label}
              </span>
              <span className="pl-5 text-meta text-sol-text-dim">{m.hint}</span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator className="bg-sol-border" />
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer text-[12px] text-sol-text"
            onClick={() => setDeleteBranch(!deleteBranch)}
          >
            {deleteBranch ? <Check className="w-3 h-3 text-sol-cyan" /> : <span className="w-3" />}
            Delete {pr.head_ref ? <span className="modern:font-mono">{pr.head_ref}</span> : "the branch"} after merging
          </DropdownMenuItem>
          <DropdownMenuSeparator className="bg-sol-border" />
          {autoOn ? (
            <DropdownMenuItem
              className="flex items-center gap-2 cursor-pointer text-[12px] text-sol-text"
              onClick={() => { void act(() => autoMerge({ ...target, enabled: false }), () => "Auto-merge off"); }}
              data-pr-auto-merge-off
            >
              <Check className="w-3 h-3 text-sol-cyan" />
              Auto-merge when checks pass
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem className="flex items-center gap-2 cursor-pointer text-[12px] text-sol-text" onClick={() => setReviewing("auto")} data-pr-auto-merge>
              <span className="w-3" />
              Auto-merge when checks pass
            </DropdownMenuItem>
          )}
          {behind && (
            <DropdownMenuItem className="flex items-center gap-2 cursor-pointer text-[12px] text-sol-text" onClick={() => setReviewing("update")} data-pr-update-branch>
              <GitBranch className="w-3 h-3" />
              Update branch from <span className="modern:font-mono">{pr.base_ref ?? "base"}</span>
            </DropdownMenuItem>
          )}
          {canBypass && (
            <>
              <DropdownMenuSeparator className="bg-sol-border" />
              <DropdownMenuItem className="flex items-center gap-2 cursor-pointer text-[12px] text-sol-yellow" onClick={() => setReviewing("bypass")} data-pr-merge-bypass>
                <ShieldOff className="w-3 h-3" />
                Bypass protection and merge
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ChangeReads ids={reads} />
      {reviewing && (
        <SwitchReview ledger={mergeReview(reviewing, pr, { method, deleteBranch, access, card, open })} onClose={() => setReviewing(null)} onConfirm={go[reviewing]} />
      )}
    </span>
  );
}

/** Everything else a pull request can have done to it, behind one button.
 *
 *  Share sits first, because handing the page to someone does not change it.
 *  Edits follow. Closing it is last, on its own, so it is never next to a
 *  copy. */
export function MoreMenu({
  pr,
  canWrite = false,
  onEditTitle,
}: {
  pr: any;
  /** Signed in, so the verbs that reach GitHub are offered. */
  canWrite?: boolean;
  onEditTitle?: () => void;
}) {
  const close = useAction(api.prCli.close);
  const reopen = useAction(api.prCli.reopen);
  const draft = useAction(api.prCli.draft);
  const reviewers = useAction(api.prCli.reviewers);
  const family = useRepoFamily();
  const [asking, setAsking] = useState(false);
  const [login, setLogin] = useState("");
  const locator = { repository: pr.repository, number: pr.number };
  const state = prStateKey(pr);
  // The link is to where the reader is (the view, the file, the lines), in
  // the public form that opens for anyone, in a browser or in the app.
  const loc = useRepoLocation();
  const here = loc.pathname.includes(`/${pr.number}`) ? `${loc.pathname}${loc.hash}` : prPageHref(pr.repository, pr.number, family);
  const pageUrl = sharePageUrl(toStandaloneHref(here));
  const githubUrl = `https://github.com/${pr.repository}/pull/${pr.number}`;
  const branch = pr.head_ref && pr.base_ref ? `${pr.head_ref} -> ${pr.base_ref}` : "";
  const openish = state === "open" || state === "draft";

  const act = async (fn: () => Promise<any>, done: string) => {
    try {
      report(await fn(), done);
    } catch (e: any) {
      toast.error(e?.message ?? "Refused");
    }
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="inline-flex items-center justify-center rounded-full border border-sol-border/60 w-7 h-7 text-sol-text-muted hover:text-sol-text hover:border-sol-border transition-colors"
            aria-label="More actions"
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60 bg-sol-bg border-sol-border">
          <CodeShareItems
            url={pageUrl}
            label="pull request"
            previewTitle={pr.title}
            githubUrl={githubUrl}
          />

          {(canWrite && onEditTitle || branch) && (
            <>
              <DropdownMenuSeparator className="bg-sol-border" />
              {canWrite && onEditTitle && (
                <CodeMenuItem icon={Pencil} onSelect={onEditTitle}>Edit title</CodeMenuItem>
              )}
              {branch && (
                <CodeMenuItem icon={GitBranch} onSelect={() => { void copyText(branch, "Branch copied"); }}>
                  Copy branch
                </CodeMenuItem>
              )}
            </>
          )}

          {canWrite && openish && (
            <>
              <DropdownMenuSeparator className="bg-sol-border" />
              <CodeMenuItem icon={UserPlus} onSelect={() => setAsking(true)}>Request a review</CodeMenuItem>
              {state === "open" && (
                <CodeMenuItem
                  icon={GitPullRequestDraft}
                  onSelect={() => { void act(() => draft({ ...locator, draft: true }), "Back to draft"); }}
                >
                  Convert to draft
                </CodeMenuItem>
              )}
              {state === "draft" && (
                <CodeMenuItem
                  icon={CircleDot}
                  onSelect={() => { void act(() => draft({ ...locator, draft: false }), "Ready for review"); }}
                >
                  Ready for review
                </CodeMenuItem>
              )}
            </>
          )}

          {canWrite && openish && (
            <>
              <DropdownMenuSeparator className="bg-sol-border" />
              <CodeMenuItem
                icon={GitPullRequestClosed}
                tone="danger"
                onSelect={() => { void act(() => close(locator), "Closed"); }}
              >
                Close without merging
              </CodeMenuItem>
            </>
          )}
          {canWrite && state === "closed" && (
            <>
              <DropdownMenuSeparator className="bg-sol-border" />
              <CodeMenuItem
                icon={RotateCcw}
                onSelect={() => { void act(() => reopen(locator), "Reopened"); }}
              >
                Reopen
              </CodeMenuItem>
            </>
          )}

          <DropdownMenuSeparator className="bg-sol-border" />
          <div className="px-2 py-1.5 text-meta text-sol-text-dim flex items-center gap-1.5 flex-wrap">
            <MenuKeyCaps action="pr.review" className="contents" /> review <MenuKeyCaps action="pr.nextThread" className="contents" /> <MenuKeyCaps action="pr.prevThread" className="contents" /> threads <MenuKeyCaps action="diff.markViewed" className="contents" /> viewed
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <Popover open={asking} onOpenChange={setAsking}>
        <PopoverTrigger asChild><span /></PopoverTrigger>
        <PopoverContent align="end" className="w-72 bg-sol-bg border-sol-border">
          <form
            className="space-y-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const who = login.trim().replace(/^@/, "");
              if (!who) return;
              await act(() => reviewers({ ...locator, add: [who] }), `Review requested from ${who}`);
              setLogin("");
              setAsking(false);
            }}
          >
            <div className="text-mark uppercase tracking-wider text-sol-text-dim">Request a review</div>
            <input
              autoFocus
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              placeholder="GitHub login"
              className="w-full h-8 rounded-md border border-sol-border/60 bg-sol-bg-alt/40 px-2.5 font-mono text-[12px] text-sol-text placeholder:text-sol-text-dim focus:border-sol-cyan focus:outline-none"
            />
            <button type="submit" className="pr-verb rounded-md px-3 py-1.5 text-[12px] font-medium">Ask</button>
          </form>
        </PopoverContent>
      </Popover>
    </>
  );
}
