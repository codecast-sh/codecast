// A trigger run as the conversation draws it (org-staffing.md S25): the
// scheduled-task frame an inject run arrives in, the prompt header a spawned
// run opens with, and a role's run with its card, folded to one line.
import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, CornerDownLeft, Zap } from "lucide-react";
import { WORKER_SETTLE_WORDS, parseScheduledTask, roleCardInitiativeLine, withoutStashedRunNote, type ScheduledTaskFrame, type WaitingSession } from "@codecast/shared/contracts";
import { AREA_STATUS_WORDS } from "@codecast/shared/contracts/orgAreas";
import { ShortcutTooltip } from "../../KeyboardShortcutsHelp";
import { waitingWords } from "../../triggerCadence";
import { EntityIdPill } from "../../EntityIdPill";
import { entityRemarkPlugins } from "../../../lib/remarkEntityIds";
import { MESSAGE_MD_REHYPE } from "../../messageMarkdown";
import { parseSpawnedTaskPrompt } from "../../sessionMessage";
import { cleanStickyContent } from "../classify";
import { formatFullTimestamp, formatRelativeTime } from "../../../lib/conversationFormat";
import { MD_COMPONENTS_NO_IMG } from "../../../lib/conversationMarkdown";
import { ReactMarkdown } from "../markdown";
import { QuietRow, QuietSummary } from "./quietRow";
import { ownPress } from "../../../lib/quietRow";
import { useMessageGist } from "../../../hooks/useMessageGist";

// Renders BOTH scheduled-run delivery formats: the `<scheduled-task>` wrapper an
// inject-type schedule drops into an existing conversation, and the plain-text
// prompt header (taskScheduler.buildPrompt) that opens a spawned run's transcript.
// Same block so the two paths read identically; the spawned format additionally
// carries mode, prior-run outcome, and completion-protocol boilerplate (collapsed —
// it's machine plumbing, not something the user should wade through).
function FoldToggle({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) {
  return (
    <button onClick={onToggle} className="flex items-center gap-1 text-meta text-sol-text-dim hover:text-sol-text-muted transition-colors">
      {open ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronRight className="w-2.5 h-2.5" />}
      {label}
    </button>
  );
}

/** The session a trigger fired for (org-staffing.md S28), on the closed line: which one waits, why and since when. */
function WaitingWords({ waiting: w, firedAt }: { waiting: WaitingSession; firedAt: number }) {
  return (
    <span className="flex min-w-0 shrink items-center gap-1.5" data-waiting-session={w.short_id}>
      <span className="shrink-0" {...ownPress}><EntityIdPill shortId={w.short_id} compact /></span>
      {(w.role ?? w.silent_lead) && <span className="shrink-0 text-sol-text-dim">@{w.role ?? w.silent_lead}</span>}
      <span className="truncate" title={w.since ? formatFullTimestamp(w.since) : undefined}>{waitingWords(w, firedAt)}</span>
    </span>
  );
}

/** The trigger's title, opening the trigger, where the person edits, pauses or cancels it. */
function TriggerName({ frame, title }: { frame: ScheduledTaskFrame | null; title: string }) {
  const className = "min-w-0 max-w-[30%] shrink-0 truncate font-medium text-sol-text-muted";
  return frame?.trigger
    ? <Link href={`/triggers/${frame.trigger}`} {...ownPress} data-cc-inline-link className={`${className} no-underline hover:underline`}>{title || frame.trigger}</Link>
    : <span className={className}>{title}</span>;
}

/** A role's trigger run (org-staffing.md S25, S28): one line at rest (the
 *  trigger, and the session that woke it when one did), opening inline to the
 *  role card the run reminded the role of, the waiting session's state and
 *  the trigger's prompt. The trigger pill opens the trigger, where the person
 *  edits, pauses or cancels it. */
/** The change the area watch fired for (org-staffing.md S29), in a few words on the closed line. */
function changeWords(c: NonNullable<ScheduledTaskFrame["change"]>): string {
  if (c.kind === "unowned_project") return `"${c.project_title}" has no owner`;
  if (c.kind === "plan_without_project") return `${c.record} "${c.record_title}" has no project`;
  if (c.kind === "project_without_goal") return `"${c.record_title}" serves no goal`;
  return `@${c.role_handle} has read ${AREA_STATUS_WORDS[c.to]} at two checks in a row`;
}

/** `unanswered`: the role's turn after this wake ended without a word to
 *  the person (ConversationView turnEndedSilent). A wake it answered needs
 *  no mark: the answer is the next thing on screen. */
function RoleWakeBlock({ frame, timestamp, unanswered = false }: { frame: ScheduledTaskFrame; timestamp: number; unanswered?: boolean }) {
  const role = frame.role!;
  const w = frame.waiting;
  const c = frame.change ?? null;
  const prompt = withoutStashedRunNote(frame.body);
  // The trigger reads as its title, which opens the trigger; the waiting
  // session is the line's one pill.
  return (
    <QuietRow
      family="brief"
      attrs={{ "data-role-wake": role.handle }}
      icon={<Zap />}
      title="Trigger"
      accent="border-sol-violet/40"
      timestamp={timestamp}
      opens="prompt"
      searchText={[w?.state, c?.line, prompt].filter(Boolean).join("\n")}
      head={<>
        <TriggerName frame={frame} title={frame.title} />
        {/* What the person focused this run on (orgReview.ts), on the closed line. */}
        {frame.focus && <span className="min-w-0 shrink truncate text-sol-text" data-run-focus={frame.focus}>{frame.focus}</span>}
        {w && <WaitingWords waiting={w} firedAt={timestamp} />}
        {unanswered && <span className="shrink-0 rounded border border-sol-yellow/40 px-1 text-meta text-sol-yellow" data-role-wake-unanswered>no reply</span>}
        {c && <span className="min-w-0 shrink truncate text-sol-text" data-area-change={c.kind}>{changeWords(c)}</span>}
      </>}
    >
      <div className="space-y-2 text-[12px]" data-role-wake-detail>
        {w?.state && <p className="text-sol-text">{w.state}</p>}
        {c && <p className="text-sol-text" data-area-change-line>{c.line}</p>}
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sol-text-muted" data-role-card>
          <dt className="text-sol-text-dim">Role</dt><dd>{role.name} <span className="text-sol-text-dim">@{role.handle}</span>{role.reports_to && <span className="text-sol-text-dim">, reports to {role.reports_to}</span>}</dd>
          <dt className="text-sol-text-dim">Looks after</dt><dd>{role.scope.length ? role.scope.join(", ") : "no area of its own"}</dd>
          {role.charter && <><dt className="text-sol-text-dim">Charter</dt><dd>{role.charter}</dd></>}
          {role.goals.length > 0 && <><dt className="text-sol-text-dim">Goals</dt><dd>{role.goals.join("; ")}</dd></>}
          {(role.initiatives?.length ?? 0) > 0 && <><dt className="text-sol-text-dim">Serves</dt><dd data-role-card-serves>{role.initiatives!.map((i) => <span key={i.short_id} className="block">{roleCardInitiativeLine(i)}</span>)}</dd></>}
        </dl>
        {prompt && (
          <div className="border-t border-sol-border/30 pt-1.5 text-sol-text-dim prose prose-invert prose-sm max-w-none" data-role-wake-prompt>
            <ReactMarkdown remarkPlugins={entityRemarkPlugins} rehypePlugins={MESSAGE_MD_REHYPE} components={MD_COMPONENTS_NO_IMG}>{prompt}</ReactMarkdown>
          </div>
        )}
      </div>
    </QuietRow>
  );
}

/** The settle word's tone: delivered reads green, a stall red, anything the
 *  parent must answer yellow, a plain turn end stays quiet. */
const WORKER_TONE: Record<string, string> = {
  done: "text-sol-green",
  blocked: "text-sol-yellow",
  permission_blocked: "text-sol-yellow",
  stopped: "text-sol-red",
};

/** One worker's report: who, what it settled on and its pinned line, on one
 *  quiet row that opens in place to the whole line. */
function WorkerReportRow({ worker: w, timestamp, first }: { worker: WaitingSession; timestamp: number; first: boolean }) {
  "use no memo"; // formatRelativeTime() reads the clock as this renders; compiled, the time shown would stop moving.
  const [open, setOpen] = useState(false);
  const toggle = () => w.state && setOpen(!open);
  return (
    <div data-waiting-session={w.short_id} data-open={open || undefined}>
      <div role="button" tabIndex={w.state ? 0 : -1} onClick={toggle} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } }}
        className={`flex min-w-0 items-center gap-1.5 px-2.5 py-1 ${w.state ? "cursor-pointer hover:bg-sol-cyan/5" : ""}`} title={w.state ? (open ? "Hide the report" : "Show the report") : undefined}>
        <CornerDownLeft className={`w-3 h-3 shrink-0 text-sol-cyan/60 ${first ? "" : "invisible"}`} />
        <span className="shrink-0" onClick={(e) => e.stopPropagation()}><EntityIdPill shortId={w.short_id} compact /></span>
        <span className={`shrink-0 ${WORKER_TONE[w.why] ?? "text-sol-text-dim"}`}>{WORKER_SETTLE_WORDS[w.why] ?? w.why.replace(/_/g, " ")}</span>
        {!open && w.state && <span className="min-w-0 flex-1 truncate text-sol-text-dim">{w.state}</span>}
        <span className="ml-auto shrink-0 text-meta text-sol-text-dim" title={formatFullTimestamp(timestamp)}>{first ? formatRelativeTime(timestamp) : null}</span>
        {w.state && (open ? <ChevronDown className="w-3 h-3 shrink-0 text-sol-text-dim" /> : <ChevronRight className="w-3 h-3 shrink-0 text-sol-text-dim" />)}
      </div>
      {open && <p className="pb-1.5 pl-[30px] pr-2.5 text-sol-text-muted break-words" data-worker-state>{w.state}</p>}
    </div>
  );
}

/** Spawned workers reporting back to the session they nest under
 *  (workerSettle.ts): one row per worker, what it settled on, and the line it
 *  pinned, kept small so it never reads as a message. The frame's body is the
 *  ask to the agent, not shown. */
function WorkerReportBlock({ frame, timestamp }: { frame: ScheduledTaskFrame; timestamp: number }) {
  const workers = frame.workers!;
  return (
    <div className="mb-2 rounded-sm border-l-2 border-sol-cyan/40 bg-sol-cyan/[0.03] py-0.5 text-[12px]" data-worker-report={workers.length}>
      {workers.map((w, i) => <WorkerReportRow key={w.short_id} worker={w} timestamp={timestamp} first={i === 0} />)}
    </div>
  );
}

/** A hosted routine's run in its conversation: one quiet line naming the
 *  routine and when it ran, linking to the routine's page. The instruction is
 *  the routine's own words to the assistant, never shown as a message. */
function HostedRoutineRunLine({ frame, timestamp }: { frame: ScheduledTaskFrame; timestamp: number }) {
  const at = new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const id = frame.trigger || frame.task_id;
  return (
    <div className="mx-auto conv-col py-1" data-hosted-routine-run={id}>
      <p className="text-[12.5px] leading-snug text-sol-text-dim" title={formatFullTimestamp(timestamp)}>
        <span>Routine · </span>
        {id ? <Link href={`/triggers/${id}`} data-cc-inline-link className="text-sol-text-muted no-underline hover:underline">{frame.title || "Routine"}</Link> : <span className="text-sol-text-muted">{frame.title || "Routine"}</span>}
        <span>{` · ${at}`}</span>
      </p>
    </div>
  );
}

/** A trigger firing, or the prompt a spawned run opens with: the trigger's name
 *  and what it tells the agent to do on one line, opening to the prompt. A run
 *  that fired for a waiting session names that session instead. */
export function ScheduledTaskBlock({ content: rawContent, timestamp, hosted = false, unanswered = false, messageId, conversationId }: { content: string; timestamp: number; hosted?: boolean; unanswered?: boolean; messageId?: string; conversationId?: string }) {
  const [showPlumbing, setShowPlumbing] = useState(false);
  const content = rawContent.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  const spawned = parseSpawnedTaskPrompt(content);
  const frame = spawned ? null : parseScheduledTask(content);
  const waiting = frame?.waiting;
  const prompt = spawned?.prompt ?? ((frame && withoutStashedRunNote(frame.body)) || cleanStickyContent(content));
  const ownLine = hosted || !!frame?.role || !!frame?.workers?.length || !!waiting;
  const gist = useMessageGist(prompt, ownLine ? undefined : messageId, conversationId);
  if (hosted && frame) return <HostedRoutineRunLine frame={frame} timestamp={timestamp} />;
  if (frame?.role) return <RoleWakeBlock frame={frame} timestamp={timestamp} unanswered={unanswered} />;
  if (frame?.workers?.length) return <WorkerReportBlock frame={frame} timestamp={timestamp} />;
  // A trigger made without a title is named by its prompt's opening words, which the summary beside it already says.
  const named = spawned?.title || frame?.title || "";
  const title = named && !prompt.replace(/\s+/g, " ").trim().startsWith(named.replace(/(…|\.\.\.)$/, "").trim()) ? named : "Trigger";
  const prevFailed = !!spawned?.previousRun && /^Failed/i.test(spawned.previousRun.summary);

  return (
    <QuietRow
      family="brief"
      icon={<Zap />}
      title={spawned ? "Trigger run" : "Trigger"}
      // Orange is a trigger's colour wherever it appears (its pill, /triggers).
      accent="border-sol-orange/40"
      timestamp={timestamp}
      opens="prompt"
      searchText={[waiting?.state, prompt, spawned?.contextSummary, spawned?.previousRun?.summary].filter(Boolean).join("\n")}
      head={<>
        <TriggerName frame={frame} title={title} />
        {/* Apply is the norm and unmarked; read-only runs get the chip. */}
        {spawned && spawned.mode !== "apply" && (
          <ShortcutTooltip label="Read-only run — investigates and reports, changes nothing" hint="file-editing tools are disabled">
            <span className="shrink-0 text-meta text-sol-cyan/90">read-only</span>
          </ShortcutTooltip>
        )}
        {prevFailed && <span className="shrink-0 text-meta text-sol-red">last run failed</span>}
        {waiting ? <WaitingWords waiting={waiting} firedAt={timestamp} /> : <QuietSummary text={gist} />}
      </>}
    >
      {waiting?.state && <p className="mb-1.5 text-[12px] text-sol-text">{waiting.state}</p>}
      <div className="text-sm text-sol-text prose prose-invert prose-sm max-w-none">
        <ReactMarkdown remarkPlugins={entityRemarkPlugins} rehypePlugins={MESSAGE_MD_REHYPE} components={MD_COMPONENTS_NO_IMG}>{prompt}</ReactMarkdown>
      </div>
      {spawned?.contextSummary && (
        <div className="mt-2 rounded border border-sol-border/30 bg-sol-bg/40 px-2 py-1.5 text-meta leading-relaxed text-sol-text-muted">
          <span className="font-medium text-sol-text-dim">Context from originating session: </span>
          {spawned.contextSummary}
        </div>
      )}
      {spawned?.previousRun && (
        <div className={`mt-2 rounded border px-2 py-1.5 text-meta leading-relaxed ${prevFailed ? "border-sol-red/30 bg-sol-red/5 text-sol-red/90" : "border-sol-border/30 bg-sol-bg/40 text-sol-text-muted"}`}>
          <span className={`font-medium ${prevFailed ? "text-sol-red" : "text-sol-text-dim"}`}>Previous run ({spawned.previousRun.ago}): </span>
          {spawned.previousRun.summary}
        </div>
      )}
      {spawned?.instructions && (
        <div className="mt-2">
          <FoldToggle label="run instructions" open={showPlumbing} onToggle={() => setShowPlumbing(!showPlumbing)} />
          {showPlumbing && (
            <pre className="mt-1 whitespace-pre-wrap break-words rounded border border-sol-border/30 bg-sol-bg/60 p-2 text-meta leading-relaxed text-sol-text-dim font-mono">{spawned.instructions}</pre>
          )}
        </div>
      )}
    </QuietRow>
  );
}
