"use client";
// Where a change is, as one track of five stages (docs/architecture/changes.md CH12). Each stage is a press that opens
// what happened there under it, one at a time; the stage that holds the now starts open, and none does once it is live.
// A stage with nothing to open is a cell and no press. Wide, the stages sit side by side with the open one's detail below them; narrow, each opens under itself.
import { Fragment, useId, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ChangeStageId, Lifecycle, LifecycleNow, LifecycleStage } from "@codecast/shared/changeLifecycle";
import type { CodeChangeFinding, CodeChangeNote, CodeChangePull } from "@codecast/shared/contracts/codeChange";
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import { STAGE_STANDS } from "@codecast/shared/changeLifecycle";
import { usePullRequestDetail, useSyncPullRequestDetail } from "../../../hooks/useSyncTimeline";
import type { ChangeAct } from "../../../hooks/useChangeAct";
import type { ChangeDeploys } from "../../../hooks/useChangeDeploys";
import type { ChangeRunRead } from "../../../hooks/useChangeRun";
import { useDecisionRow } from "../../../hooks/useDecisionRow";
import { useT } from "../../../hooks/useI18n";
import { deployRows } from "../../../lib/changes/deployRows";
import { attemptsOf, cardElsewhere, commitsOf, landingFacts, landingPull, lineFor, saysTheRound, listedChecks, notesByStage, openStage, seen, settledCard, stageHolds, stageOfAttempt, stationsByStage, unspoken, unspokenWord } from "../../../lib/changes/page";
import type { CodeChangeView } from "../../../lib/changes/record";
import { STAGE_GLYPH } from "../../../lib/changes/stageGlyph";
import { focusStep } from "../../../lib/changes/steps";
import { decisionHref } from "../../../lib/decisionLinks";
import { foldChecks, type PrCheck } from "../../../lib/prView";
import type { ReportRun } from "../../../lib/line/runReport";
import { commitPageHref, repoBlobHref } from "../../../lib/repoView";
import { CiMark } from "../../ci/CiMark";
import { CollapsibleBody } from "../../CollapsibleBody";
import { CauseRunList, RunPathView } from "../../line/RunReport";
import { PRChecks } from "../../pr/PRChecks";
import { MarkdownRenderer } from "../../tools/MarkdownRenderer";
import { RunGate } from "../../WorkflowContextPanel";
import { ChangeDeployRows, ChangeLiveRows } from "./ChangeDeployRows";
import { PullReviews } from "./PullReviews";
import { When } from "./When";

type Held = { change: CodeChangeView; lifecycle: Lifecycle; read: ChangeRunRead; deploys: ChangeDeploys; act: ChangeAct | null };

/** The speaking run's stations by the stage each belongs to, and the one stage that links to the run itself. A deploy with its targets listed says more than its station does. */
function stepsOf({ change, lifecycle, read, deploys, act }: Held) {
  const listed = deployRows(change, deploys.held).length > 0;
  const by = stationsByStage(read.run ? read.steps : [], listed);
  const last = (["deploy", "land", "check"] as const).find((id) => by[id].length);
  const href = read.run ? `/workflows/runs/${read.run._id}` : null;
  // The button beside the now may open it already.
  const attempt = read.run && href && !(act?.kind === "link" && act.href === href) ? { stage: last ?? (lifecycle.now.stage === "work" ? "work" as const : stageOfAttempt(read.run)), href } : null;
  return { by, attempt, stages: new Set<ChangeStageId>([...(["check", "land", "deploy"] as const).filter((id) => by[id].length), ...(attempt ? [attempt.stage] : [])]) };
}

export function ChangeStages(held: Held) {
  const { change, lifecycle, read } = held;
  const { now } = lifecycle;
  const t = useT();
  const base = useId();
  // What the person pressed; until they do, the track follows the change.
  const [pressed, setPressed] = useState<ChangeStageId | null | undefined>(undefined);
  const steps = stepsOf(held);
  const card = cardElsewhere(change, read.ask, now);
  const holds = (id: ChangeStageId | null) => { const s = lifecycle.stages.find((x) => x.id === id); return !!s && stageHolds(s, change, now, steps.stages, card?.stage ?? null); };
  const wanted = pressed === undefined ? openStage(lifecycle) : pressed;
  const open = holds(wanted) ? wanted : null;
  return (
    <section className="cho-section" data-change-stages={open ?? ""} aria-label={t("Stages")}>
      <div className="cho-track" data-tone={now.tone}>
        {lifecycle.stages.map((s) => {
          const isOpen = open === s.id;
          return (
            <Fragment key={s.id}>
              <StageCell stage={s} now={s.id === now.stage ? now : null} press={holds(s.id) ? { open: isOpen, panel: `${base}-${s.id}`, go: () => setPressed(isOpen ? null : s.id) } : null} />
              {isOpen ? (
                <div id={`${base}-${s.id}`} role="region" aria-label={t(s.label)} className="cho-panel" data-change-stage-detail={s.id}>
                  <StageDetail {...held} stage={s} steps={steps} card={card?.stage === s.id ? card.id : null} />
                </div>
              ) : null}
            </Fragment>
          );
        })}
      </div>
    </section>
  );
}

/** One stage of the track: a press that opens it, or a plain cell where it holds nothing more than it says. */
function StageCell({ stage, now, press }: { stage: LifecycleStage; now: LifecycleNow | null; press: { open: boolean; panel: string; go: () => void } | null }) {
  const t = useT();
  const word = now?.word ?? null;
  const Glyph = STAGE_GLYPH[stage.state];
  const unread = !word && unspoken(stage);
  const says = word ?? (unread ? null : STAGE_STANDS[stage.state]) ?? null;
  // A bar and a check say reached or not; these two are the ones a bar alone leaves to guess.
  const plain = unread ? t(unspokenWord(stage)) : !press && !word && (stage.state === "skipped" || stage.state === "unknown") ? t(STAGE_STANDS[stage.state]!) : null;
  // The now is said above the track: the stage that holds it does not say it again.
  const short = plain ?? ([now?.word, now?.detail].some((w) => w && stage.short?.toLowerCase().includes(w.toLowerCase())) ? null : stage.short);
  const face = (
    <>
      <i className="cho-bar" aria-hidden />
      <span className="cho-stage-name">
        {Glyph && !unread ? <Glyph className="cho-stage-glyph" aria-hidden strokeWidth={stage.state === "failed" ? 3 : 2.5} /> : null}
        <b>{t(stage.label)}</b>
        {says && !plain ? <span className="sr-only">{t(says)}</span> : null}
      </span>
      {press ? <ChevronDown className="cho-stage-chevron" aria-hidden /> : null}
      {short ? <span className="cho-stage-short">{short}</span> : null}
    </>
  );
  const at = { className: "cho-stage", "data-stage": stage.id, "data-state": stage.state, "data-now": word ? "" : undefined, "aria-current": word ? ("step" as const) : undefined };
  if (!press) return <div {...at}>{face}</div>;
  return <button type="button" {...at} data-press="" aria-expanded={press.open} aria-controls={press.open ? press.panel : undefined} onClick={press.go}>{face}</button>;
}

function StageDetail({ stage, change, lifecycle, deploys, steps, card }: Held & { stage: LifecycleStage; steps: ReturnType<typeof stepsOf>; /** Somebody else's open card, in the stage it holds. */ card: string | null }) {
  const notes = notesByStage(change)[stage.id];
  const said = lineFor(stage, change, lifecycle.now);
  // The round's CI and review stand in its steps, each with its session: one line that adds them up is a third telling.
  const line = stage.id === "check" && said && saysTheRound(said, steps.by.check) ? null : said;
  const { id } = stage;
  const at = id === "live" ? null : <Steps stage={id} steps={id === "work" ? [] : steps.by[id]} attempt={steps.attempt?.stage === id ? steps.attempt.href : null} />;
  return (
    <>
      {line ? <p className="cho-line" data-change-stage-line>{line}</p> : null}
      {card ? <TheirCard id={card} /> : null}
      {id === "work" ? <><WorkDetail change={change} />{at}</> : null}
      {id === "check" ? <>{at}<PullReviews change={change} /><PullChecks change={change} /><Findings change={change} /></> : null}
      {id === "land" ? <><LandDetail change={change} now={lifecycle.now} redMain={deploys.redMain} />{at}</> : null}
      {id === "deploy" ? <><ChangeDeployRows change={change} deploys={deploys} />{at}</> : null}
      {id === "live" ? <ChangeLiveRows change={change} /> : null}
      {notes.length ? <Notes notes={notes} /> : null}
      {id === "check" || id === "land" ? <OlderAttempts stage={id} change={change} /> : null}
    </>
  );
}

// ── Work ─────────────────────────────────────────────────────────────────────

function WorkDetail({ change }: { change: CodeChangeView }) {
  const t = useT();
  return change.started_at ? <p className="cho-line">{t("Started")} <When at={change.started_at} /></p> : null;
}

// ── somebody else's card ─────────────────────────────────────────────────────

/** The question another person answers: what is asked and since when, one press from the whole card. Its answers are theirs. */
function TheirCard({ id }: { id: string }) {
  const t = useT();
  const card = useDecisionRow(id);
  return (
    <div className="cho-row" data-change-card={id}>
      <Link href={decisionHref(card ?? { _id: id })} className="cho-ask">{card?.question ?? t("Open the card")}</Link>
      {card ? <span className="cho-aside">{card.short_id ? <span className="cho-id">{card.short_id}</span> : null}{card.created_at ? <When at={card.created_at} /> : null}</span> : null}
    </div>
  );
}

// ── what each attempt did ────────────────────────────────────────────────────

/** The speaking run's stations that belong to this stage, and the way to the run itself. */
function Steps({ stage, steps, attempt }: { stage: "work" | "check" | "land" | "deploy"; steps: ChangeRunRead["steps"]; attempt: string | null }) {
  const t = useT();
  if (!steps.length && !attempt) return null;
  // The one that runs, waits or failed is what the reader came for: it leads, and the rest keep their order.
  const focus = focusStep(steps);
  const rows = focus ? [focus, ...steps.filter((s) => s !== focus)] : steps;
  return (
    <div data-change-steps={stage}>
      {rows.length ? <RunPathView phases={[{ key: "steps", label: "", steps: rows, routine: [], folded: [], state: "done" }]} ended focus={focus?.id} /> : null}
      {attempt ? <Link href={attempt} className="cho-link" data-change-attempt>{t("Open the attempt")}<ChevronRight aria-hidden /></Link> : null}
    </div>
  );
}

/** The attempts before the one that speaks, in the stage each got to. One the reader may not see says only whether it goes on. */
function OlderAttempts({ stage, change }: { stage: "check" | "land"; change: CodeChangeView }) {
  const t = useT();
  const { speaks, older, unseen } = attemptsOf(change);
  const here = older.filter((r) => stageOfAttempt(r) === stage);
  const hidden = stage === "check" ? unseen : [];
  if (!here.length && !hidden.length) return null;
  return (
    <div data-change-older={here.length}>
      {speaks ? <h3 className="cho-h3">{t("Other attempts")}</h3> : null}
      {here.length ? <CauseRunList runs={here as unknown as ReportRun[]} newest={speaks?.created_at} /> : null}
      {hidden.map((r, i) => <p key={i} className="cho-line" data-change-unseen-run={r.live ? "live" : "ended"}>{r.live ? t("A private attempt, still going") : t("A private attempt, ended")}</p>)}
    </div>
  );
}

/** The pull request's own checks: how many passed, and every one of them on a press. A red one opens them. */
function PullChecks({ change }: { change: CodeChangeView }) {
  const t = useT();
  const pr = listedChecks(change);
  const fold = foldChecks(pr?.checks as PrCheck[] | undefined);
  const [pressed, setPressed] = useState<boolean | null>(null);
  if (!pr || !fold.total) return null;
  const open = pressed ?? fold.failed > 0;
  return (
    <div data-change-checks={fold.failed ? "failed" : fold.pending ? "running" : "passed"}>
      <button type="button" className="cho-row" aria-expanded={open} onClick={() => setPressed(!open)}>
        <ChevronRight className="cho-chevron" aria-hidden />
        <span>{t("Checks")}</span>
        {/* Open, the list counts them itself. */}
        {open ? null : (
          <span className="cho-aside">
            {fold.failed ? <span className="cho-gone">{t("{count} failed", { count: fold.failed })}</span> : null}
            <span>{t("{passed} of {total} passed", { passed: fold.passed, total: fold.total })}</span>
          </span>
        )}
      </button>
      {open ? <PullCheckRows pr={pr} change={change} /> : null}
    </div>
  );
}

function PullCheckRows({ pr, change }: { pr: CodeChangePull; change: CodeChangeView }) {
  useSyncPullRequestDetail(pr._id);
  const detail = usePullRequestDetail(pr._id);
  const checks = ((detail?.checks as PrCheck[] | undefined) ?? (pr.checks as unknown as PrCheck[]));
  const sessions = (change.writers ?? []).flatMap((w) => (isPrivateLink(w) ? [] : [{ id: w.conversation_id, title: w.title ?? w.short_id ?? "" }]));
  return <PRChecks checks={checks} pr={pr.state === "open" ? pr : undefined} sessionChoices={sessions} />;
}

function Findings({ change }: { change: CodeChangeView }) {
  const t = useT();
  const all = change.findings ?? [];
  if (!all.length) return null;
  // What is still to be dealt with first.
  const rows = [...all].sort((a, b) => Number(a.resolved) - Number(b.resolved) || b.created_at - a.created_at);
  return (
    <div data-change-findings={rows.filter((f) => !f.resolved).length}>
      <h3 className="cho-h3">{t("Findings")}</h3>
      <ul className="cho-findings">{rows.map((f) => <Finding key={f._id} finding={f} change={change} />)}</ul>
    </div>
  );
}

function Finding({ finding: f, change }: { finding: CodeChangeFinding; change: CodeChangeView }) {
  const t = useT();
  const place = f.file_path ? `${f.file_path}${f.line_number ? `:${f.line_number}` : ""}` : null;
  const ref = change.landed_sha ?? change.head_sha ?? seen<CodeChangePull>(change.pr)?.head_sha;
  const href = f.file_path && change.repository && ref ? `${repoBlobHref(change.repository, ref, f.file_path)}${f.line_number ? `#L${f.line_number}` : ""}` : null;
  const said = f.disposition ?? (f.resolved ? "resolved" : null);
  return (
    <li data-change-finding={said ?? "open"}>
      <div className="cho-finding-head">
        {f.severity ? <b data-severity={f.severity}>{t(f.severity)}</b> : null}
        {place ? href ? <Link href={href}><code>{place}</code></Link> : <code>{place}</code> : null}
        {said ? <span className="cho-aside">{t(said)}</span> : null}
      </div>
      <CollapsibleBody collapsedHeight={120}><MarkdownRenderer content={f.content} className="cho-prose" /></CollapsibleBody>
    </li>
  );
}

/** What a landing waits for and has: the pull request's checks, review and base branch, and the red main that holds it back. */
function LandingFacts({ change, now, redMain }: { change: CodeChangeView; now: LifecycleNow; redMain: ChangeDeploys["redMain"] }) {
  const t = useT();
  const pr = change.landed_at ? null : landingPull(change);
  const main = now.action === "main_run";
  if (!pr && !main) return null;
  const Red = STAGE_GLYPH.failed!;
  return (
    <ul className="cho-list" data-change-landing-pull={pr?.number}>
      {main ? (
        <li className="cho-fact-row" data-fact="main" data-state="failed">
          <Red aria-hidden strokeWidth={2.5} />
          <span>{t("CI failed on main")}</span>
          {redMain ? <Link href={redMain.href}><code>{redMain.sha.slice(0, 7)}</code></Link> : null}
        </li>
      ) : null}
      {(pr ? landingFacts(pr) : []).map((f) => {
        const Glyph = STAGE_GLYPH[f.state];
        return (
          <li key={f.key} className="cho-fact-row" data-fact={f.key} data-state={f.state}>
            {Glyph ? <Glyph aria-hidden strokeWidth={2.5} /> : <i className="cho-dot" aria-hidden />}
            <span>{t(f.words, { branch: pr!.base_ref || "main" })}</span>
          </li>
        );
      })}
    </ul>
  );
}

function LandDetail({ change, now, redMain }: { change: CodeChangeView; now: LifecycleNow; redMain: ChangeDeploys["redMain"] }) {
  const t = useT();
  const commits = change.landed_at ? commitsOf(change) : [];
  const settled = settledCard(change);
  const [open, setOpen] = useState(false);
  return (
    <>
      {commits.length ? (
        <ul className="cho-list" data-change-landing>
          {commits.map((c) => (
            <li key={c.sha} className="cho-row">
              {change.repository ? <Link href={commitPageHref(change.repository, c.sha)}><code>{c.sha.slice(0, 7)}</code></Link> : <code>{c.sha.slice(0, 7)}</code>}
              {c.subject ? <span className="cho-cut">{c.subject}</span> : null}
              <span className="cho-aside">{c.sha === change.landed_sha ? <CiMark repository={change.repository} sha={c.sha} compact /> : null}<When at={c.at ?? change.landed_at!} /></span>
            </li>
          ))}
        </ul>
      ) : null}
      <LandingFacts change={change} now={now} redMain={redMain} />
      {settled ? (
        <div data-change-settled-card={settled}>
          <button type="button" className="cho-row" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronRight className="cho-chevron" aria-hidden /><span>{t("Answered card")}</span>
          </button>
          {open ? <RunGate run={{ gate_decision_id: settled }} className="cho-card" /> : null}
        </div>
      ) : null}
    </>
  );
}

// ── notes ────────────────────────────────────────────────────────────────────

const NOTE_WORD: Record<CodeChangeNote["kind"], string | null> = { blocker: "Blocker", review: "Review", progress: null, note: null };

function Notes({ notes }: { notes: CodeChangeNote[] }) {
  const t = useT();
  return (
    <ul className="cho-notes" data-change-notes={notes.length}>
      {notes.map((n) => {
        const session = seen(n.session);
        const word = NOTE_WORD[n.kind];
        return (
          <li key={n._id} data-note-kind={n.kind}>
            <div className="cho-finding-head">
              {word ? <b>{t(word)}</b> : null}
              {session ? <Link href={`/conversation/${session.conversation_id}`} className="cho-cut">{session.title || session.short_id || t("a session")}</Link> : <span>{n.session ? t("Private session") : n.author}</span>}
              <span className="cho-aside"><When at={n.created_at} /></span>
            </div>
            <CollapsibleBody collapsedHeight={160}><MarkdownRenderer content={n.text} className="cho-prose" /></CollapsibleBody>
          </li>
        );
      })}
    </ul>
  );
}
