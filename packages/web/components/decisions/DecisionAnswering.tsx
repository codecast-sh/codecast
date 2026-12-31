"use client";
// How a decision is answered wherever its whole page shows: the decision page
// (DecisionDocument) and the line's fix decision (LineDecision) both read the
// same state from useDecisionAnswering and draw the same answer section, so an
// answer, a reopen, a grant or a closed banner reads one way on both.
import { useCallback, useMemo, useState, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import { useMutation } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { toast } from "sonner";
import { AlertTriangle, ShieldCheck, Undo2 } from "lucide-react";
import { autonomyOn } from "@codecast/shared/contracts/roleAutonomy";
import { answerOpenToChange } from "@codecast/shared/contracts";
import { CHECKING_LABEL, CHECKING_NEXT, CHECKING_YOURS, isCheckingDecision, takesAnswerFrom, UNPASSED_LABEL, unpassedNote } from "@codecast/shared/contracts/decisionChecking";
import { CARD_GATE_NODE_ID } from "@codecast/shared/contracts/changeCard";
import { useInboxStore, useTrackedStore, type SessionDecisionItem, type DecisionDetailItem, type DecisionAnswerInput } from "../../store/inboxStore";
import { answersForOthers, mayAnswerFromDocument } from "../../store/decisionAnswering";
import { useStoredQuery } from "../../hooks/useStoredQuery";
import { useDecisionDetail, useSyncDecisionDetail } from "../../hooks/useSyncDecisionDetail";
import { useWorkflowRun } from "../../hooks/useSyncWorkflows";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { approvalScope, closedDecisionWords, type ReportRun } from "../../lib/line/runReport";
import { lineRefHref } from "../../lib/line/lineWorkspaceUrl";
import { causeDoubt } from "../../lib/line/lineTrace";
import { chosenOptions, ladderRecommendation } from "../../lib/decisionLinks";
import { isOwnWordsTalk } from "../../lib/decisionAnswer";
import { useOpenSessionAfterTalk } from "../../hooks/useOpenSessionAfterTalk";
import { EntityIdPill } from "../EntityIdPill";
import { Button } from "../ui/button";
import { AskAgain } from "../line/AskAgain";
import { DecisionAnswerControls, DecisionRecordedAnswer } from "./DecisionAnswerControls";
import { PersonChip } from "./DecisionParties";
import { MarkdownRenderer } from "../tools/MarkdownRenderer";
import { SupersededNote } from "../SupersededNote";
import { ReaskButton } from "../line/widgets/ReaskRun";
import { answererNameOf, cardAnswerIndexes, cardOutcome, settledAgo } from "./ChangeCardView";

const api = _api as any;

type CauseRow = Parameters<typeof causeDoubt>[0] & { short_id?: string; _id?: string; status?: string; project_id?: string; workflow_run_id?: string };
/** One scan per change of the tasks collection, cached by ref: the selector runs on every store change. */
const causeCache = new WeakMap<object, Map<string, CauseRow | null>>();
const causeByShortId = (tasks: Record<string, CauseRow> | undefined, ref: string): CauseRow | null => {
  if (!tasks) return null;
  let byRef = causeCache.get(tasks);
  if (!byRef) { byRef = new Map(); causeCache.set(tasks, byRef); }
  if (byRef.has(ref)) return byRef.get(ref)!;
  let hit: CauseRow | null = null;
  for (const id in tasks) if (tasks[id]?.short_id === ref) { hit = tasks[id]; break; }
  byRef.set(ref, hit);
  return hit;
};

/**
 * One decision's whole page, from the store: the live row from sessionDecisions
 * (optimistic answers land there first) and the page context from
 * decisionDetails, which useSyncDecisionDetail feeds from getWithDoc. `id` is a
 * short id ("sd-N") or a Convex id.
 */
export function useDecisionPage(id: string | undefined) {
  const { ready, missing, gone, error } = useSyncDecisionDetail(id);
  const detail = useDecisionDetail(id);
  // The store holds the row before the page's context arrives (the queue, or the team's line decisions): the decision
  // paints from it at once, and the context (its doc, task, ladder) fills in when getWithDoc answers.
  const liveRow = useInboxStore((s) => s.sessionDecisions[detail?._id ?? id ?? ""] as SessionDecisionItem | undefined);
  const meId = useInboxStore((s) => String(s.currentUser?._id ?? ""));
  // The store row is the queue's or the team's; the detail's copy is the server's read.
  // Any signed-in reader answers either way: a role on the ladder that heard
  // it first, or a decision asked of somebody else, keeps it out of their
  // queue, not out of their hands (onAnswer adopts the detail's copy first).
  const decision: SessionDecisionItem | null = liveRow ?? detail?.decision ?? null;
  const shown = useMemo(() => detail ?? (liveRow ? rowOnlyDetail(liveRow) : null), [detail, liveRow]);
  return { ready, missing, gone, error: error ?? null, detail: shown, decision, answerable: !!liveRow || (!!detail && mayAnswerFromDocument(detail, meId)) };
}

/** A decision's page before its context arrives: the row alone, nothing yet known around it. */
function rowOnlyDetail(row: SessionDecisionItem): DecisionDetailItem {
  return { _id: row._id, decision: row, doc: null, task: null, stack: null, ladder: [], asked_users: [], holder_role: null, grant_offer: null, grant: null };
}

export type DecisionAnswering = ReturnType<typeof useDecisionAnswering>;

/** Everything a full decision surface derives to answer it: the answer actions, who holds it, its outcome and banner. */
/** `trial`: the decision is a trial run's, where the surface knows it beyond the row's own flag (an older row in a trial project). */
/** `act`: false when the host itself carries what to do next (the problem page's new run): a settled decision's banner then
 *  says only its state and when, with no sentence or link of its own. */
export function useDecisionAnswering(decision: SessionDecisionItem, detail: DecisionDetailItem, answerable: boolean, trial = !!decision.trial, act = true) {
  const s = useTrackedStore([(st) => st.currentUser?._id]);
  const meId = String(s.currentUser?._id ?? "");
  const answerDecision = useInboxStore((st) => st.answerDecision);
  const reopenDecision = useInboxStore((st) => st.reopenDecision);
  const adoptDecision = useInboxStore((st) => st.adoptDecision);
  const now = useCoarseNow(30_000);
  const run = useWorkflowRun(decision.workflow_run_id) as ReportRun | null | undefined;
  // A card's cause, as the store holds it, for a doubt its grounding or review raised.
  const cardTask = decision.card?.cause.task ?? null;
  const causeRow = useInboxStore((st) => (cardTask ? causeByShortId(st.tasks as unknown as Record<string, CauseRow>, cardTask) : null));
  const doubt = causeRow ? causeDoubt(causeRow) : null;

  // A card still with its readers is its own people's to answer all the same (takesAnswerFrom); everyone else waits.
  const askedIds = detail.asked_users.length ? detail.asked_users.map((u) => u._id) : decision.asked_user_ids;
  const checkingForMe = isCheckingDecision(decision) && takesAnswerFrom({ ...decision, asked_user_ids: askedIds }, meId);
  // A decision a newer state of its line replaced waits on nobody: it reads as replaced, with no answers to press.
  const pending = (decision.status === "pending" || checkingForMe) && !detail.superseded;
  const rec = ladderRecommendation(decision);
  // An answer on record a person may still change (answerOpenToChange): the
  // controls stay up with the answer marked, and a new pick goes to the agent.
  const changeable = answerable && answerOpenToChange(decision);
  // Single, multi and rank answer on the option rows themselves; a form answers on its fields in the footer.
  const answerInOptions = (pending || changeable) && answerable && (decision.kind ?? "single") !== "form";
  const verdictBar = (answerInOptions || changeable) && !!cardAnswerIndexes(decision);
  const chosen = new Set<number>(chosenOptions(decision));

  const openAfterTalk = useOpenSessionAfterTalk();
  const onAnswer = useCallback((input: DecisionAnswerInput) => {
    adoptDecision(decision._id);
    answerDecision(decision._id, input);
    if (isOwnWordsTalk(decision, input)) openAfterTalk(decision.conversation_id);
  }, [adoptDecision, answerDecision, decision, openAfterTalk]);
  const onDismiss = useCallback(() => onAnswer({ dismiss: true }), [onAnswer]);
  // The store action flips the row on the draft (the page re-renders as
  // pending at once); the reopenDecision side effect does the server write.
  const onReopen = useCallback(() => {
    reopenDecision(decision._id);
    toast.success("Reopened, back in your queue.");
  }, [reopenDecision, decision._id]);

  const holderLine = decision.holder?.kind === "role"
    ? `held by ${detail.holder_role?.name ?? "a role"} under a grant`
    : detail.asked_users.length
      ? `held by ${detail.asked_users.map((u) => u.name).join(", ")}`
      : "held by its people";
  // Answering for somebody else is allowed; the page says so where the
  // answer is given, and the server tells the people who answered for them.
  const heldNote = pending && answerable && answersForOthers(detail, meId) ? (
    <div className="mb-3 flex items-start gap-2 rounded-lg border border-sol-yellow/40 bg-sol-yellow/5 px-3 py-2 text-[12px] text-sol-text-muted">
      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-sol-yellow" />
      <span>
        {holderLine[0].toUpperCase() + holderLine.slice(1)}. You can still answer it; {detail.asked_users.map((u) => u.name).join(", ") || "its people"} will be told you answered for them.
      </span>
    </div>
  ) : null;

  const answeredBy = decision.answered_by;
  const answeredPerson = answeredBy?.kind === "user" ? detail.asked_users.find((u) => u._id === answeredBy.id) : undefined;
  const answeredByLine = !answeredBy
    ? null
    : answeredBy.kind === "policy"
      ? <>answered by policy: stack <span className="modern:font-mono">{detail.stack?.short_id ?? answeredBy.id.replace(/^stack:/, "")}</span> default</>
      : answeredBy.kind === "role"
        ? <>answered by {detail.holder_role?.name ?? detail.ladder.find((h) => h.role_id === answeredBy.id)?.role?.name ?? "a role"} under a grant</>
        : <span className="inline-flex items-center gap-1.5 flex-wrap">answered by <PersonChip userId={answeredBy.id} fallbackName={answeredPerson?.name ?? (answeredBy.id === meId ? "you" : "a person")} fallbackImage={answeredPerson?.avatar_url} />{answeredBy.via && <>through their agent in <EntityIdPill id={answeredBy.via} type="session" compact /></>}{answeredBy.agent_tab && <>in an agent's tab</>}</span>;

  // A settled change card says what happened once: the verdict, who gave it and when, as the card's last line.
  const answererName = answererNameOf(detail, meId);
  // An approval names what it covered: a proposal's approval approved building the fix, never a ship.
  // A trial answer approved nothing: it has no scope to name.
  const scope = decision.status === "answered" && !trial ? approvalScope(decision.gate_node_id, decision.options?.[chosenOptions(decision)[0] ?? -1]?.label) : null;
  const outcome = decision.card ? cardOutcome(decision, answererName, now, trial) : null;

  // Reopen is the people's (asked_users): gate on the detail's people set, not
  // on whether the 24 hour queue cache still holds the row.
  const isPerson = detail.asked_users.some((u) => u._id === meId);
  const canReopen = decision.status === "answered" && answeredBy?.kind === "role" && !!decision.grant_id && isPerson && answerable;

  // Settled without an answer: the banner names what happened in plain words,
  // then what it means for the work (runReport closedDecisionWords).
  const closed = decision.status === "withdrawn" || decision.status === "dismissed";
  const closedWords = closed ? closedDecisionWords(decision.status as "withdrawn" | "dismissed", run) : null;
  // A card whose run went on without it can be asked again while it is still the cause's newest run.
  const cause = causeRow;
  const askAgain = !!closedWords?.askAgain && !!cause?._id && (cause.status === "open" || cause.status === "backlog") && (!cause.workflow_run_id || cause.workflow_run_id === decision.workflow_run_id);
  // A decision whose run waits at a step its flow renamed or dropped can be asked again on the flow as it is now, by
  // the run's owner (whose machine runs it), through the problem the run works (`cast workflow reask <task>`). A run
  // pinned to library versions (`flow_versions`) re-reads its pinned graph, where the old step still stands, so asking
  // again would only ask the same outdated question: no button. A trial's own surfaces carry their Re-ask.
  const reaskDecision = useInboxStore((st) => st.reaskDecision);
  const reaskable = decision.status === "pending" && !trial && act && (detail.superseded?.why === "station_gone" || detail.superseded?.why === "line_changed")
    && run?.status === "paused" && !!run.task_id && !(run as { flow_versions?: unknown[] }).flow_versions?.length
    && !!meId && String((run as { user_id?: string }).user_id ?? "") === meId;
  // With its readers: only its own people may answer yet (the server refuses anyone else), so anyone else reads what
  // it waits on and gets no controls, and its people get the controls with a line saying the readers are not done.
  const checking = isCheckingDecision(decision) && !checkingForMe;
  const banner: ReactNode = checking ? (
    <span data-decision-checking><b className="font-semibold text-sol-text">{CHECKING_LABEL}.</b> {CHECKING_NEXT}</span>
  ) : checkingForMe ? (
    <span data-decision-checking><b className="font-semibold text-sol-text">{CHECKING_LABEL}.</b> {CHECKING_YOURS}</span>
  ) : decision.status === "pending" && detail.superseded ? (
    <span className="inline-flex flex-wrap items-center gap-3">
      <SupersededNote superseded={detail.superseded} runId={decision.workflow_run_id} />
      {reaskable && <ReaskButton at={decision.reask_at ?? detail.reask_at ?? 0} subject={decision.short_id ?? decision.question} onReask={() => reaskDecision(decision._id)} onRefused={() => useInboxStore.getState().reaskRefused(decision._id)} className="inline-flex items-center gap-1.5 rounded-md border border-sol-border px-2.5 py-1 text-[12px] text-sol-text hover:border-sol-text-dim disabled:opacity-60" />}
    </span>
  ) : pending && decision.unpassed ? (
    <div data-decision-unpassed>
      <b className="font-semibold text-sol-text">{UNPASSED_LABEL}.</b> {unpassedNote(decision.unpassed)}
      {(decision.checks ?? []).filter((c) => c.findings && c.verdict !== "pass").map((c) => (
        <details key={c.angle} className="mt-2">
          <summary className="cursor-pointer text-sol-text-muted hover:text-sol-text">{c.angle === "record" ? "What the fact check found" : "What the first read found"}</summary>
          <div className="mt-1"><MarkdownRenderer content={c.findings} /></div>
        </details>
      ))}
    </div>
  ) : closedWords && !act ? (
    <b className="font-semibold text-sol-text" data-banner-state>{closedWords.headline.split(":")[0]}{decision.resolved_at ? ` · ${settledAgo(decision.resolved_at, now)}` : ""}</b>
  ) : closedWords ? (
    <>
      <b className="font-semibold text-sol-text">{closedWords.headline}{!closedWords.askAgain && decision.resolved_at ? ` ${settledAgo(decision.resolved_at, now)}` : ""}.</b>{" "}
      {closedWords.detail}
      {cardTask && closedWords.askAgain && <> <Link href={lineRefHref(cardTask)} className="underline decoration-dotted underline-offset-2 hover:text-sol-text" data-banner-trace>See its timeline</Link>.</>}
      {askAgain && <div className="mt-2"><AskAgain taskId={cause!._id!} projectId={cause!.project_id ?? null} /></div>}
    </>
  ) : null;

  // The answer section shows unless the answer already sits on the options or the card's outcome line says it all.
  const answerSection = !checking && (!pending || !answerInOptions) && (!outcome || canReopen || !!detail.grant_offer) && !(closed && !canReopen && !detail.grant_offer);

  return {
    meId, now, run, cardTask, doubt, pending, changeable, rec, answerInOptions, verdictBar, chosen, onAnswer, onDismiss, onReopen,
    holderLine, heldNote, answeredByLine, scope, outcome, canReopen, closed, closedWords, checking, banner, answerSection,
  };
}

/** The answer on record: what was chosen, what an approval covered, who answered and when. */
export function DecisionAnswerRecord({ decision, a }: { decision: SessionDecisionItem; a: DecisionAnswering }) {
  return (
    <>
      <DecisionRecordedAnswer decision={decision} />
      {a.scope && <div className="mt-2 text-[12.5px] text-sol-text-muted" data-decision-approval-scope>{a.scope}{decision.gate_node_id !== CARD_GATE_NODE_ID ? ", not shipping it. Shipping asks again on its own card." : "."}</div>}
      {(a.answeredByLine || decision.resolved_at) && (
        <div className="mt-2 flex items-center gap-1.5 flex-wrap text-[12px] text-sol-text-dim">
          {a.answeredByLine}
          {decision.resolved_at && <span>{a.answeredByLine ? "· " : "Answered "}{settledAgo(decision.resolved_at, a.now)}</span>}
        </div>
      )}
    </>
  );
}

/** The answer section: the controls while it waits, else the answer on record, a reopen and a grant offer.
 *  `recorded`: the page already says the answer where its options were, so the panel keeps only what follows it (reopen, a grant offer). */
export function DecisionAnswerPanel({ decision, detail, answerable, a, keys = true, keyScope, recorded = false }: { decision: SessionDecisionItem; detail: DecisionDetailItem; answerable: boolean; a: DecisionAnswering; keys?: boolean; keyScope?: RefObject<HTMLElement | null>; recorded?: boolean }) {
  const grant = useMutation(api.sessionDecisions.grant);
  if (a.pending) {
    return answerable ? (
      <>
        <h2 className="decision-kicker mb-3">Your answer</h2>
        {a.heldNote}
        <DecisionAnswerControls decision={decision} onAnswer={a.onAnswer} onDismiss={a.onDismiss} keys={keys} keyScope={keyScope} recommendation={a.rec} />
      </>
    ) : (
      <div className="text-sm text-sol-text-dim">{a.holderLine[0].toUpperCase() + a.holderLine.slice(1)}. Sign in to answer it.</div>
    );
  }
  return (
    <>
      {!a.outcome && !recorded && (
        <>
          <h2 className="decision-kicker mb-2">{decision.status === "answered" ? "The answer" : a.closedWords?.headline ?? "Closed without an answer"}</h2>
          <DecisionAnswerRecord decision={decision} a={a} />
        </>
      )}
      {a.changeable && decision.kind === "form" && (
        <div className="mt-4" data-decision-change-form>
          <h2 className="decision-kicker mb-3">Change your answer</h2>
          <DecisionAnswerControls decision={decision} onAnswer={a.onAnswer} keys={keys} keyScope={keyScope} recommendation={a.rec} />
        </div>
      )}
      {a.canReopen && (
        <Button variant="outline" size="xs" onClick={a.onReopen} className="mt-3">
          <Undo2 />Disagree and reopen
        </Button>
      )}
      {detail.grant_offer && (
        <GrantOffer offer={detail.grant_offer} decisionId={decision._id} ladder={detail.ladder} grant={grant} />
      )}
    </>
  );
}

// "Let this role answer questions like this here" (D2): shown when the
// person picked what a role recommended and the role earned it (3 agreements
// from 2 askers, reported by getWithDoc). Who may grant is the server's rule
// (may_grant: the role's host, the personal scope owner, or an admin of the
// role's team); a role below trust stage "decide" earns the grant but it
// takes effect only once the role is promoted.
function GrantOffer({ offer, decisionId, ladder, grant }: {
  offer: NonNullable<DecisionDetailItem["grant_offer"]>;
  decisionId: string;
  ladder: DecisionDetailItem["ladder"];
  grant: (args: any) => Promise<any>;
}) {
  const hop = ladder.find((h) => h.role_id === offer.role_id);
  const mayGrant = offer.may_grant;
  const { data: brief } = useStoredQuery(api.org.brief, { role_id: offer.role_id });
  const trust: string | undefined = brief?.role?.trust;
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const onGrant = useCallback(async () => {
    setBusy(true);
    try {
      const r = await grant({ role_id: offer.role_id, category: offer.category, scope_key: offer.scope_key, from_decision_id: decisionId });
      if (r?.error) toast.error(r.error);
      else { setDone(true); toast.success(r?.already_granted ? "Already granted" : `${offer.role_name} now answers ${offer.category} questions here for 30 days`); }
    } catch (e: any) {
      toast.error(e?.message ?? "Could not grant");
    } finally {
      setBusy(false);
    }
  }, [grant, offer, decisionId]);
  const scope = offer.scope_key.split(":")[0];
  return (
    <div className="mt-4 rounded-lg border border-sol-cyan/30 bg-sol-cyan/5 p-3">
      <div className="text-sm text-sol-text">
        You agreed with <span className="text-sol-cyan">{offer.role_name}</span> {offer.agreements} times on {offer.category} questions in this {scope}, from {offer.askers} different sessions.
      </div>
      {!autonomyOn(trust) && (
        <div className="mt-1 text-[12px] text-sol-text-dim">
          Grants take effect once {offer.role_name} starts work on its own.{" "}
          {hop?.role && <Link href={`/org/${hop.role.short_id ?? hop.role._id}`} className="text-sol-blue hover:underline">Open its settings</Link>}
        </div>
      )}
      {done ? (
        <div className="mt-2 text-[12px] text-sol-green">Granted.</div>
      ) : mayGrant ? (
        <Button variant="cyan" size="xs" onClick={onGrant} disabled={busy} className="mt-2">
          <ShieldCheck />Let {offer.role_name} answer {offer.category} questions here
        </Button>
      ) : (
        <div className="mt-1 text-[12px] text-sol-text-dim">The role's host or a team admin can grant it.</div>
      )}
    </div>
  );
}

/** Whether a card's attached doc only says the card's own fields again (the
 *  line's decide step writes "What is wrong: ... What this changes: ..."). */
export function restatesCard(doc: string | undefined, card: { wrong?: string; change?: string }): boolean {
  const flat = (t: string | undefined) => (t ?? "").replace(/\s+/g, " ").trim();
  const d = flat(doc);
  const wrong = flat(card.wrong).slice(0, 80);
  const change = flat(card.change).slice(0, 80);
  return !!d && ((!!wrong && d.includes(wrong)) || (!!change && d.includes(change)));
}
