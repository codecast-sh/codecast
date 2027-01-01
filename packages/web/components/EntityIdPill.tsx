import { PausedRunDot } from "./PausedRunDot";
import React, { useState, useCallback, useRef, useEffect, useContext, useMemo } from "react";
import { useChangesRepository, useMentionedChange } from "../hooks/useMentionedChange";
import { UnlistedBranch } from "./changes/UnlistedBranch";
import { ChangeChip } from "./changes/ChangeChip";
import { changeRowOf } from "../lib/changes/rows";
import { useChangeReach, type RepoChange } from "../hooks/useRepoChanges";
import { callPartDeepHref } from "@codecast/shared/contracts";
import { repoObjectDeepHref } from "../lib/repoView";
import { ShortId } from "./ShortId";
import Link from "next/link";
import { RoleFace } from "./org/RoleFace";
import { RoleHoverCard, RoleHoverContent, SessionFace } from "./identity";
import { PersonHoverContent } from "./identity/PersonHoverCard";
import { sessionIdentity } from "../lib/sessionIdentity";
import { useIdentityPrefs } from "../hooks/useIdentityPrefs";
import {
  Map as MapIcon, Target,
  ArrowUpRight,
  MessageSquare,
  FolderOpen,
  FileText,
  Folder,
  Flag,
  Network,
  Phone,
  Signpost,
  Check,
  Zap,
  GitPullRequest,
  GitCommitHorizontal,
  ChevronDown,
  Radio,
  Film,
  Workflow,
  Hexagon,
  UserRound,
  Diff,
} from "lucide-react";
import { taskVisual } from "./TaskStatusBadge";
import { DECISION_STATE } from "../lib/entityCardAccent";
import { Mark } from "./Mark";
import { deployMarkId, taskStatusMarkId } from "../lib/marks/work";
import { GoalHoverContent } from "./initiatives/GoalHoverContent";
import { Popover, PopoverContent, PopoverAnchor } from "./ui/popover";
import { useHoverCard } from "../hooks/useHoverCard";
import { HoverCardClose } from "../lib/hoverCardsOff";
import { stripMarkdown, docContentPreview } from "../lib/notificationText";
import {
  parseEntityUrl,
  parseSharedEntityUrl,
  parsePublishedPageUrl,
  parseClaudeArtifactUrl,
  parseLinkPreviewUrl,
  parseMessageRefUrl,
  isEntityId,
  entityMentionRegex,
  bareEntityIdRegex,
  MESSAGE_REF_PREFIX,
  CONTEXTUAL_PR_REF_PREFIX,
  parseContextualPrRef,
  parseDeployRunRef,
  pullRequestRepository,
  parseRepoObjectId,
  parseCallRef,
  parseReplayRef,
  replayRefId,
  replayRefStart,
  formatCallTime,
  repoObjectId,
  repoObjectGitHubUrl,
  type EntityType,
} from "../lib/entityLinks";
import { isOnThreadRoute, openSessionAtMessage } from "../lib/openSessionAtMessage";
import { SharedMessageCard, SharedMessagePill } from "./SharedMessageCard";
import { AuthorAvatar } from "./entityDisplay";
import { taskPriorityBadge } from "../lib/taskPriority";
import {
  STATUS_COLOR,
  STATUS_LABEL,
  TYPE_LABEL,
  relativeTime,
  useEntityResolution,
} from "../lib/entityDisplay";
import { repoObjectRefOf } from "../lib/repoObjects";
import { githubLocationHref } from "../lib/repoNavigation";
import { loopbackLinkUrl } from "../lib/browserPaneLinks";
import { inAppPath } from "../lib/openIntent";
import { LoopbackUrlPill } from "./LoopbackUrlPill";
import { CallTurns, CardMetaLine, EntityObjectCard } from "./EntityObjectCard";
import { productViewLink } from "./line/widgets/ProductViewLink";
import { CallMomentPicture } from "./calls/CallMomentFrame";
import { DocEmbed } from "./DocEmbed";
import { DatePill } from "./DatePill";
import { FilePathLink } from "./FilePathLink";
import { useTaskPlace } from "../lib/taskHrefContext";
import { FilePathContext, filePathMention, parseFilePathHref, type FilePathContextValue } from "../lib/filePathLinks";
import { useKnownWorktrees } from "../hooks/useKnownWorktrees";
import { worktreeRefOfCode } from "./worktree/worktreeModel";
import { WorktreePill } from "./worktree/WorktreePill";
import { ClaudeArtifactEmbed, ClaudeArtifactPill, LinkPreviewCard, PublishedPageEmbed, PublishedPagePill } from "./PublishedPageEmbed";
import { useOpenLinkedSession } from "../hooks/useOpenLinkedSession";
import { REF_NTH_ATTR, REF_NAMED_ATTR, REF_SUFFIX_ATTR } from "../lib/remarkEntityIds";
import { CALL_PART_ATTR, REF_CERTAIN_ATTR } from "../lib/remarkEntityCards";
import { useIsEstablishedRef } from "../hooks/entityMentionScope";
import { describeTaskCadence, stoppedByCloseText, taskStateLabel } from "./triggerCadence";
import { chosenOptions } from "../lib/decisionLinks";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useWorkspaceFeature } from "../lib/teamFeatures";
import { SessionHoverContent } from "./SessionHoverContent";
import { DocDates } from "./DocDates";
import { useRevealRef } from "../lib/revealHost";
import { RevealOpenLink } from "./ObjectReveal";
import { TaskCardBand } from "./tasks/TaskSessionAction";
import { plainParagraphs } from "@codecast/shared/contracts/plainText";
import { ModObjectPill } from "./mods/ModObjectPill";
import { ProviderIcon, SOURCE_PROVIDER_LABEL, SOURCE_STATE, sourceFacts } from "./ops/parts";
import { replayFacts, replayTitle } from "./ops/opsModel";
import { ModPaneEmbed } from "./mods/ModPaneEmbed";
import { OBJECT_REF_PREFIX } from "@codecast/shared/contracts/mods";
import { actionsRunKey } from "@codecast/shared/contracts/deploys";
import { parseIssueLink } from "@codecast/shared/contracts/issueLinks";
import { MessageIssueLink } from "./tasks/MessageIssueLink";
import { DeployPillSuffix } from "./deploys/deployRefLook";
import { OwnerFace, PriorityPill, RankMark } from "./priorities/PriorityRef";
import { useTaskPriority } from "../hooks/useTaskPriority";
import { DeployHoverContent, ProductionReach } from "./deploys/DeployHoverContent";
import { ChangeHoverContent } from "./changes/ChangeHoverContent";
import { ChangePillState } from "./changes/ChangePillState";
import { CarriedChange } from "./changes/CarriedChange";
import { ChangeUnread } from "./changes/ChangeUnread";
import { changeOver } from "../lib/changes/reference";
import { RefChangeSegment } from "./changes/RefChangeSegment";
import { usePrFace } from "../hooks/useRefLifecycle";
import { accentVar } from "../lib/externalEvents";
import { CommitHoverContent, PullRequestHoverContent, RepoObjectUnknownHoverContent } from "./RepoObjectHoverContent";
import { deployLook } from "../lib/deploys/deployLook";
import { deployPillSuffix, isRollback, runRefKey } from "../lib/deploys/deployPill";
import { pillCopyRef } from "../lib/copyRefs";
import { publicUrl } from "@codecast/shared/entities";

export { SessionHoverContent };

/** Kinds whose hover card already names the kind (its own word, or GenericHoverContent's). */
const KIND_IN_CARD = new Set<string>(["doc", "flow", "project", "proposal"]);
/** Kinds whose pill draws the kind's own glyph. */
const PILL_KINDS = new Set<string>(["session", "plan", "trigger", "doc", "project", "role", "person", "proposal", "call", "source", "replay", "flow", "priority", "commit", "change"]);


// `date:<iso>` optionally trailed by `|<label>` — the payload remarkEntityIds
// writes for a serialized date pill (`@[<label> date:<iso>]`).
function parseDateRef(text: string): { iso: string; label?: string } | null {
  const m = text.match(/^date:(\d{4}-\d{2}-\d{2})(?:\|(.*))?$/i);
  if (!m) return null;
  return { iso: m[1], label: m[2] || undefined };
}

// Status/priority/type vocabulary, the display atoms (AuthorAvatar,
// SessionSummaryBlock, relativeTime, taskPeople) and the id→entity resolution
// hook all live in entityDisplay.tsx, shared with EntityObjectCard — one
// implementation, so an object reads the same as a pill, a hover card, and a
// shared-object card.

/** A task's description as the card previews it: plain paragraphs, no blank
 *  lines between them, and each link as its host, so the clamp holds words. */
function taskPreview(description: string): string {
  return plainParagraphs(description)
    .replace(/<?https?:\/\/([^/\s>]+)[^\s>)]*>?/g, "$1")
    .replace(/\n{2,}/g, "\n")
    .slice(0, 900);
}

/** `showPriority` false: on a priority's own rows, where the priority is the page. */
function TaskHoverContent({ task, showPriority = true }: { task: any; showPriority?: boolean }) {
  const { icon: StatusIcon, color: statusColor, label: statusLabel } = taskVisual(task.status);
  const linked = useTaskPriority(showPriority ? task : null);
  const priority = taskPriorityBadge(task.priority);
  const kind = task.task_type && task.task_type !== "task" ? task.task_type : null;
  const labels: string[] = task.labels ?? [];

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <StatusIcon className={`w-3.5 h-3.5 flex-shrink-0 mt-0.5 ${statusColor}`} />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug">
            {task.title || task.short_id}
          </div>
          <div className="flex items-center gap-2 mt-1">
            <span className={`text-meta font-medium ${statusColor}`}>{statusLabel}</span>
            {priority && (
              <>
                <span className="text-sol-text-dim/60">·</span>
                <span className={`inline-flex items-center gap-0.5 text-meta ${priority.color}`}>
                  <priority.icon className="w-2.5 h-2.5" />
                  {priority.label}
                </span>
              </>
            )}
            {kind && (
              <>
                <span className="text-sol-text-dim/60">·</span>
                <span className="text-meta text-sol-text-muted capitalize">{kind}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {linked && (
        // The priority it serves, under its title: the card sits inside a link, so this names it rather than linking.
        <div data-task-priority={linked.short_id} className="flex min-w-0 items-center gap-1.5 pl-[22px] text-meta text-sol-cyan" title={`${linked.short_id}: ${linked.title}`}>
          {/* Whose it is, before its rank: a teammate's #8 is their eighth, not the viewer's. */}
          <OwnerFace row={linked} />
          <RankMark rank={linked.rank} />
          <span className="truncate">{linked.title}</span>
        </div>
      )}

      {task.description && (
        <p className="text-meta text-sol-text-muted line-clamp-[8] leading-relaxed whitespace-pre-line pl-[22px]">
          {taskPreview(task.description)}
        </p>
      )}

      {(task.plan || labels.length > 0) && (
        <div className="space-y-1">
          {task.plan && (
            <div className="flex min-w-0 items-center gap-2 text-meta text-sol-cyan">
              <MapIcon className="w-3.5 h-3.5 flex-shrink-0" />
              <span className="truncate">{task.plan.title}</span>
            </div>
          )}
          {labels.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5 pl-[22px]">
              {labels.map((l) => (
                <span key={l} className="rounded bg-sol-magenta/10 px-1.5 text-meta leading-[1.6] text-sol-magenta">
                  {l}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PlanHoverContent({ plan }: { plan: any }) {
  const statusColor = STATUS_COLOR[plan.status || "active"] || "text-sol-text-muted";
  const statusLabel = STATUS_LABEL[plan.status] || plan.status;

  const tasks = plan.tasks || [];
  const doneCount = tasks.filter((t: any) => t.status === "done").length;
  const total = tasks.length;
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <MapIcon className={`w-3.5 h-3.5 flex-shrink-0 mt-0.5 ${statusColor}`} />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug">
            {plan.title || plan.short_id}
          </div>
          <span className={`text-meta font-medium ${statusColor}`}>{statusLabel}</span>
        </div>
      </div>

      {plan.goal && (
        <p className="text-meta text-sol-text-muted line-clamp-2 leading-relaxed pl-[22px]">
          {stripMarkdown(plan.goal).slice(0, 200)}
        </p>
      )}

      {total > 0 && (
        <div className="flex items-center gap-2 pl-[22px]">
          <div className="flex-1 h-1.5 rounded-full bg-sol-border/30 overflow-hidden">
            <div
              className="h-full rounded-full bg-sol-green transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="text-meta text-sol-text-dim font-mono">
            {doneCount}/{total}
          </span>
        </div>
      )}

      {tasks.length > 0 && (
        <div className="space-y-0.5 pl-[22px] max-h-[120px] overflow-y-auto">
          {tasks.slice(0, 6).map((t: any) => {
            const { icon: Icon, color } = taskVisual(t.status);
            return (
              <div key={t._id} className="flex items-center gap-1.5 py-0.5 text-meta">
                <Icon className={`w-2.5 h-2.5 flex-shrink-0 ${color}`} />
                <span className={`truncate ${t.status === "done" ? "line-through text-sol-text-dim" : "text-sol-text-muted"}`}>
                  {t.title}
                </span>
              </div>
            );
          })}
          {tasks.length > 6 && (
            <div className="text-meta text-sol-text-dim pt-0.5">+{tasks.length - 6} more</div>
          )}
        </div>
      )}

      <div className="flex items-center justify-between pt-1 border-t border-sol-border/40">
        <ShortId id={plan.short_id} className="text-meta text-sol-text-dim" />
        <span className="text-meta text-sol-text-dim inline-flex items-center gap-0.5">
          Open <ArrowUpRight className="w-2.5 h-2.5" />
        </span>
      </div>
    </div>
  );
}

// What a decision reference has to answer at a glance: the question, whether
// it is still open, and the option labels with the chosen ones marked. What
// each option means lives on the decision page, one click away.
/** A task's or a plan's hover card body by short id, resolved only once the card opens (the priority page's item rows). */
export function WorkItemHoverContent({ id, kind }: { id: string; kind: "task" | "plan" }) {
  const { entity, href } = useEntityResolution(id, kind);
  return (
    <>
      <div className="p-3">
        {!entity ? <div className="text-meta text-sol-text-dim">{id}</div> : kind === "task" ? <TaskHoverContent task={entity} showPriority={false} /> : <PlanHoverContent plan={entity} />}
      </div>
      {/* The same band a task reference's card ends with: who works it, Start or Resume, Open. */}
      {kind === "task" && entity && <TaskCardBand task={entity} open={<RevealOpenLink href={href} label="Open task" variant="compact" />} />}
    </>
  );
}

function DecisionHoverContent({ decision }: { decision: SessionDecisionItem }) {
  const state = DECISION_STATE[decision.status] ?? DECISION_STATE.pending;
  const chosen = new Set(chosenOptions(decision));
  const shown = decision.options.slice(0, 4);
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <Signpost className={`w-3.5 h-3.5 flex-shrink-0 mt-0.5 ${state.color}`} />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug line-clamp-3">{decision.question}</div>
          <div className="flex items-center gap-2 mt-1 text-meta">
            <span className={`font-medium ${state.color}`}>{state.label}</span>
            {decision.status === "pending" && !decision.blocking && <span className="text-sol-blue">advisory</span>}
            {decision.status === "answered" && decision.answer_text && !chosen.size && (
              <span className="text-sol-text-muted truncate">{decision.answer_text}</span>
            )}
            <span className="text-sol-text-dim">{relativeTime(decision.resolved_at ?? decision.created_at)}</span>
          </div>
        </div>
      </div>
      {shown.length > 0 && (
        <div className="space-y-1 pl-[22px]">
          {shown.map((option, i) => (
            <div key={i} className={`flex items-start gap-1.5 text-meta leading-snug ${chosen.has(i) ? "text-sol-green" : "text-sol-text-muted"}`}>
              {chosen.has(i) ? <Check className="w-3 h-3 mt-px flex-shrink-0" /> : <span className="w-3 flex-shrink-0 text-center font-mono text-meta text-sol-text-dim">{i + 1}</span>}
              <span className="line-clamp-2">{option.label.replace(" (Recommended)", "")}</span>
            </div>
          ))}
          {decision.options.length > shown.length && (
            <div className="text-meta text-sol-text-dim pl-[18px]">+{decision.options.length - shown.length} more</div>
          )}
        </div>
      )}
      <div className="flex items-center justify-between pt-1 border-t border-sol-border/40">
        {decision.short_id ? <ShortId id={decision.short_id} className="text-meta text-sol-text-dim" /> : <span />}
        <span className="text-meta text-sol-text-dim inline-flex items-center gap-0.5">
          Open <ArrowUpRight className="w-2.5 h-2.5" />
        </span>
      </div>
    </div>
  );
}

// What a source reference has to answer at a glance: which feed it is, whether
// it is healthy, and if not, the error in its own words. The vocabulary is the
// Ops page's (ops/parts), so a source reads the same in prose and on Ops.
function SourceHoverContent({ source }: { source: any }) {
  const state = SOURCE_STATE[source.status as keyof typeof SOURCE_STATE] ?? SOURCE_STATE.active;
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <ProviderIcon provider={source.provider} className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug">{source.name}</div>
          <div className="flex items-center gap-2 mt-1 text-meta">
            <span className={`font-medium ${state.ink}`}>{state.label}</span>
            <span className="text-sol-text-dim/60">·</span>
            <span className="text-sol-text-muted">{SOURCE_PROVIDER_LABEL[source.provider as keyof typeof SOURCE_PROVIDER_LABEL] ?? source.provider}</span>
          </div>
        </div>
      </div>
      {source.last_error && (
        <p className="text-meta text-sol-red line-clamp-3 leading-relaxed pl-[22px]">{source.last_error}</p>
      )}
      <div className="pl-[22px] text-meta text-sol-text-dim">{sourceFacts(source).join(" · ")}</div>
      <div className="flex items-center justify-between pt-1 border-t border-sol-border/40">
        <ShortId id={source.short_id} className="text-meta text-sol-text-dim" />
        <span className="text-meta text-sol-text-dim inline-flex items-center gap-0.5">
          Open in Ops <ArrowUpRight className="w-2.5 h-2.5" />
        </span>
      </div>
    </div>
  );
}

// What a flow reference answers at a glance: its name, what it is for, and the
// steps a change passes through. The steps themselves open from its card.
function FlowHoverContent({ flow }: { flow: any }) {
  const path = (flow.stations ?? []).filter((s: any) => s.main).map((s: any) => s.label).join(" → ");
  return (
    <div className="min-w-0">
      <div className="text-xs font-medium text-sol-text leading-snug">{flow.label}<span className="ml-1.5 text-mark uppercase tracking-wide text-sol-text-dim">{flow.kind === "segment" ? "Segment" : "Flow"}</span></div>
      {flow.description ? <div className="mt-1 text-meta text-sol-text-muted leading-snug">{flow.description}</div> : null}
      {path ? <div className="mt-1.5 modern:font-mono text-meta text-sol-text-muted leading-snug">{path}</div> : null}
      <ShortId id={flow.short_id} className="mt-1.5 text-meta text-sol-text-dim" />
    </div>
  );
}

// What a replay reference has to answer at a glance: whose session on which
// page, what broke in it, and, for a moment, which second. The player is not
// in the hover (a capture is megabytes of page); the moment alone on its line
// embeds it, and the link opens the replay there.
function ReplayHoverContent({ replay, rawId }: { replay: any; rawId: string }) {
  const at = replayRefStart(parseReplayRef(rawId));
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <Film className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-sol-magenta" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug break-all">{replayTitle(replay) ?? replay.short_id}</div>
          <div className="mt-1 text-meta text-sol-text-muted">{replayFacts(replay).join(" · ")}</div>
        </div>
      </div>
      <div className="flex items-center justify-between pt-1 border-t border-sol-border/40">
        <ShortId id={at != null ? replayRefId(replay.short_id, at) : replay.short_id} className="text-meta text-sol-text-dim" />
        <span className="text-meta text-sol-text-dim inline-flex items-center gap-0.5">
          {at != null ? `Open at ${formatCallTime(at)}` : "Open in Ops"} <ArrowUpRight className="w-2.5 h-2.5" />
        </span>
      </div>
    </div>
  );
}

// What a trigger reference has to answer at a glance: what it does, when it
// fires next, and whether its last run went badly. Cadence and state wording
// come from triggerCadence — the same helpers the /triggers rows and the
// conversation strip use, so one trigger reads identically everywhere.
function TriggerHoverContent({ trigger }: { trigger: any }) {
  const cadence = describeTaskCadence(trigger);
  const state = stoppedByCloseText(trigger) ?? taskStateLabel(trigger, Date.now());
  const failing = trigger.last_run_failed || trigger.last_run_needs_attention;
  const stateColor =
    trigger.status === "paused"
      ? "text-sol-yellow"
      : failing
        ? "text-sol-red"
        : "text-sol-orange";

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <Zap className={`w-3.5 h-3.5 flex-shrink-0 mt-0.5 ${stateColor}`} />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug">
            {trigger.display_title || trigger.title || trigger.short_id}
          </div>
          <div className="flex items-center gap-2 mt-1">
            <span className={`text-meta font-medium ${stateColor}`}>{cadence}</span>
            <span className="text-sol-text-dim/60">·</span>
            <span className="inline-flex items-center gap-1 text-meta text-sol-text-muted">
              <PausedRunDot task={trigger} />
              {state}
            </span>
          </div>
        </div>
      </div>

      {(trigger.display_summary || trigger.prompt) && (
        <p className="text-meta text-sol-text-muted line-clamp-3 leading-relaxed pl-[22px]">
          {stripMarkdown(trigger.display_summary || trigger.prompt).slice(0, 220)}
        </p>
      )}

      {trigger.last_run_at && (
        <div className="pl-[22px] text-meta text-sol-text-dim">
          <span className={failing ? "text-sol-red" : ""}>
            {failing ? "Last run failed" : "Last run"} {relativeTime(trigger.last_run_at)}
          </span>
          {trigger.run_count > 0 && <span className="text-sol-text-dim"> · {trigger.run_count} runs</span>}
        </div>
      )}

      <div className="flex items-center justify-between pt-1 border-t border-sol-border/40">
        <ShortId id={trigger.short_id} className="text-meta text-sol-text-dim" />
        <span className="text-meta text-sol-text-dim inline-flex items-center gap-0.5">
          Open <ArrowUpRight className="w-2.5 h-2.5" />
        </span>
      </div>
    </div>
  );
}

const MENTION_RE = entityMentionRegex();

function MentionPill({ name, entityId }: { name: string; entityId?: string }) {
  if (entityId?.startsWith("doc:") && entityId.length > 4) {
    return <EntityIdPill type="doc" id={entityId.slice(4)} />;
  }
  if (entityId?.startsWith("date:")) {
    const date = parseDateRef(entityId);
    if (date) return <DatePill iso={date.iso} label={name} />;
  }
  if (entityId?.startsWith("label:")) {
    return (
      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded text-meta font-medium leading-[1.4] bg-sol-magenta/10 text-sol-magenta border border-sol-magenta/20 align-baseline">
        @{name}
      </span>
    );
  }
  const namePill = (
    <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded text-meta font-medium leading-[1.4] bg-sol-blue/10 text-sol-blue border border-sol-blue/20 align-baseline">
      @{name}
    </span>
  );
  if (entityId && isEntityId(entityId)) {
    return <EntityIdPill shortId={entityId} fallback={namePill} />;
  }
  return namePill;
}

/** `@[Title id]` mentions drawn as pills. With `bareIds`, a bare `ct-123`
 *  in the plain text between them is drawn as a pill too. */
export function TextWithMentions({ text, bareIds = false }: { text: string; bareIds?: boolean }) {
  const parts: React.ReactNode[] = [];
  const plain = (chunk: string, base: number) => {
    if (!bareIds) { parts.push(chunk); return; }
    const bare = bareEntityIdRegex();
    let at = 0;
    let b: RegExpExecArray | null;
    while ((b = bare.exec(chunk))) {
      if (b.index > at) parts.push(chunk.slice(at, b.index));
      parts.push(<EntityIdPill key={`b${base + b.index}`} shortId={b[0]} />);
      at = b.index + b[0].length;
    }
    if (at < chunk.length) parts.push(chunk.slice(at));
  };
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  MENTION_RE.lastIndex = 0;
  while ((match = MENTION_RE.exec(text)) !== null) {
    if (match.index > lastIndex) plain(text.slice(lastIndex, match.index), lastIndex);
    const name = match[1].trim();
    const entityId = match[2];
    parts.push(<MentionPill key={match.index} name={name} entityId={entityId} />);
    lastIndex = MENTION_RE.lastIndex;
  }
  if (lastIndex < text.length) plain(text.slice(lastIndex), lastIndex);
  return <>{parts.length > 0 ? parts : [text]}</>;
}

// The remark plugin numbers each mention within one markdown body
// (`data-ref-nth`) and marks the ones the author spelled out as
// `@[Title id]` (`data-ref-named`). Read them off the element props here, and
// strip them so the plain-element fallbacks do not leak them into the DOM.
function takeMentionProps(props: any): { mention: MentionInfo; rest: any } {
  const { [REF_NTH_ATTR]: nth, [REF_NAMED_ATTR]: named, [REF_SUFFIX_ATTR]: suffix, ...rest } = props ?? {};
  return {
    mention: { nth: Number(nth) || undefined, named: named != null && named !== false, suffix: typeof suffix === "string" ? suffix : undefined },
    rest,
  };
}

/** A change a message names, its reach fed while drawn. */
function MentionedChange({ change, label }: { change: RepoChange; label: string }) {
  useChangeReach(change.reach_ref);
  const row = changeRowOf(change);
  return <ChangeChip lifecycle={row.lifecycle} label={label} links={row.links} writers={row.writers} />;
}

export function EntityAwareCode({ children, className, ...allProps }: any) {
  const text = String(children);
  const worktrees = useKnownWorktrees();
  const { mention: mentionInfo, rest: props } = takeMentionProps(allProps);
  const entity = !className && isEntityId(text);
  // A worktree named by its folder or by the branch it has checked out. Checked
  // before the file link, which would otherwise claim the folder as a path.
  const worktree = className || entity || !worktrees ? null : worktreeRefOfCode(text, worktrees.checkouts);
  // A branch on its way to live draws as its change (changes.md CH4), whether a worktree, a pull request or a push
  // carries it. Asked before any return: a streaming span's text can turn into an entity id between renders.
  const change = useMentionedChange(className || entity ? "" : text, !!worktree && worktree.worktree.branch === text);
  const changesRepo = useChangesRepository();
  // The fallback keeps a non-entity Convex-shaped string (message id, hash)
  // rendered as the inline code it was written as.
  if (entity) {
    return <EntityIdPill shortId={text} mention={mentionInfo} fallback={<code className={className} {...props}>{children}</code>} />;
  }
  const code = <code className={className} {...props}>{children}</code>;
  if (change === "unlisted" && !worktree) return <UnlistedBranch repository={changesRepo!} name={text}>{code}</UnlistedBranch>;
  if (change && change !== "unlisted") return <MentionedChange change={change} label={text} />;
  if (worktree) return <WorktreePill repository={worktrees!.repository} path={worktree.worktree.path}>{text}</WorktreePill>;
  // `lib/foo.ts:38` in backticks — the commonest way an agent names a file.
  // The code span keeps its look; the link wraps it.
  const mention = className ? null : filePathMention(text);
  if (mention) return <FilePathLink path={mention.path} line={mention.line} column={mention.column}>{code}</FilePathLink>;
  return code;
}

/**
 * A pull request named by number alone (`pr:#N|<as written>`, minted by
 * remarkEntityIds) completes to `owner/repo#N` from the repository the
 * conversation knows that PR in, else its own (pullRequestRepository), and wears a pill that reads as the text written. With no
 * repository in context it is not a reference at all and prints back verbatim,
 * and neither is a lone `#N` the conversation does not know as a pull request.
 */
function contextualPrReference(payload: string, ctx: FilePathContextValue | null, mention?: MentionInfo): React.ReactNode | null {
  const ref = parseContextualPrRef(payload);
  if (!ref) return null;
  const repository = pullRequestRepository(ref.number, ctx?.pullRequestIds, ctx?.repository);
  if (!repository) return <>{ref.label}</>;
  const id = repoObjectId({ type: "pr", repository, number: ref.number });
  if (ref.bare && !ctx?.pullRequestIds?.has(id)) return <>{ref.label}</>;
  return (
    <EntityIdPill
      type="pr"
      id={id}
      certain
      label={ref.label}
      mention={mention}
    />
  );
}

// Custom-text `/conversation/<id>#msg-<id>` link: jump to that message in
// the thread when we are already on it; otherwise the href is the same
// deep link RedirectToInbox reads.
function MessageDeepLink({
  conversationId,
  messageId,
  className,
  children,
}: {
  conversationId: string;
  messageId: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const dest = `/conversation/${conversationId}#msg-${messageId}`;
  return (
    <Link
      href={dest}
      className={className}
      onClick={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (!isOnThreadRoute()) return;
        e.preventDefault();
        openSessionAtMessage(conversationId, messageId);
      }}
    >
      {children}
    </Link>
  );
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return "";
  }
}

export function EntityAwareLink({ href, children, ...allProps }: any) {
  const { mention, rest } = takeMentionProps(allProps);
  // The part of a call a pasted link named (remarkEntityCards): its pill and card open there.
  const { [CALL_PART_ATTR]: callPart, ...props } = rest as Record<string, any>;
  // The conversation this link sits in, when there is one: its repository is
  // what a bare `#3263` refers to.
  const pathCtx = useContext(FilePathContext);
  {
    // Transclusion: ![[doc:<id>]] arrives as a link whose TEXT is
    // "embed:doc:<id>" (the embed:// href is dropped by react-markdown's url
    // sanitizer, same as entity:// below). Renders the doc body in full.
    const embedText = typeof children === "string" ? children : Array.isArray(children) ? children.map(String).join("") : String(children ?? "");
    if (embedText.startsWith("embed:doc:") && embedText.length > 10) {
      return <DocEmbed id={embedText.slice(10)} />;
    }
    // A connected app's view alone on its line (`embed:view:<ref>`, remarkEntityIds): the view itself.
    if (embedText.startsWith("embed:view:")) {
      const view = productViewLink(embedText.slice(6), true);
      if (view) return view;
    }
    // A references-only paragraph or list, promoted by remarkEntityCards: the
    // text payload is `card:<count>:<ref>`, and the reference renders as a
    // browsable preview card instead of a pill. Count = how many cards share
    // the row, so a lone card can be richer than one in a group.
    //
    // The marker class gates authenticity: this renderer is shared by every
    // markdown surface, but only links the plugin itself rewrote carry
    // `entity-card-ref` — a hand-typed `[card:1:…](url)` in a doc stays an
    // ordinary link instead of smuggling a block card into a <p>.
    const fromCardPlugin = typeof (props as any).className === "string" && (props as any).className.includes("entity-card-ref");
    const cardMatch = fromCardPlugin ? /^card:(\d+):(.+)$/.exec(embedText) : null;
    if (cardMatch) {
      const count = Math.max(1, Number(cardMatch[1]) || 1);
      // A conversation message is its own reference kind (see entityLinks:
      // MESSAGE_REF_PREFIX) — no entity table, so it has its own card.
      if (cardMatch[2].startsWith(MESSAGE_REF_PREFIX)) return <SharedMessageCard refId={cardMatch[2]} count={count} />;
      // A pull request or commit named by URL (stamped by remarkEntityCards)
      // stays a reference when codecast holds no row: the certain pill, whose
      // hover says where the object lives.
      const certainRef = (props as any)[REF_CERTAIN_ATTR] ? parseRepoObjectId(cardMatch[2]) : null;
      return (
        <EntityObjectCard
          refId={cardMatch[2]}
          count={count}
          to={callPart}
          unresolved={certainRef ? <EntityIdPill type={certainRef.type} id={cardMatch[2]} certain /> : undefined}
        />
      );
    }
    // A page URL alone on its own line, hoisted by remarkEntityIds into
    // "embed:artifact:<slug>|<caption>" (a published codecast page),
    // "embed:claude:<id>|<caption>" (a Claude artifact) or
    // "embed:link:<encoded url>|<caption>" (any other web page) — the page
    // renders inline as a card.
    const pageEmbed = /^embed:(artifact|claude|link|mod):([^|]+)(?:\|([\s\S]*))?$/.exec(embedText);
    if (pageEmbed) {
      const [, kind, id, caption] = pageEmbed;
      // A mod's pane link alone on a line: the running pane itself, live.
      if (kind === "mod") {
        const [mod, pane] = id.split("/");
        return <ModPaneEmbed mod={mod} pane={pane || undefined} caption={caption} />;
      }
      if (kind === "artifact") return <PublishedPageEmbed slug={id} caption={caption} />;
      if (kind === "link") {
        const url = parseLinkPreviewUrl(safeDecode(id));
        // A GitHub Actions run that carries a deploy is that deploy; any other run keeps its preview.
        if (url && actionsRunKey(url)) return <div><EntityIdPill type="deploy" id={url} fallback={<LinkPreviewCard url={url} caption={caption} />} /></div>;
        if (url) return <LinkPreviewCard url={url} caption={caption} />;
      } else {
        return <ClaudeArtifactEmbed id={id} caption={caption} />;
      }
    }
  }
  if (href?.startsWith("entity://")) {
    const ref = href.slice(9);
    if (ref.startsWith("doc:")) return <EntityIdPill type="doc" id={ref.slice(4)} mention={mention} />;
    if (ref.startsWith(MESSAGE_REF_PREFIX)) return <SharedMessagePill refId={ref} />;
    if (ref.startsWith(OBJECT_REF_PREFIX)) return <ModObjectPill shortId={ref.slice(OBJECT_REF_PREFIX.length)} />;
    if (ref.startsWith("view:")) return productViewLink(ref, false) ?? <>{children}</>;
    const date = parseDateRef(ref);
    if (date) return <DatePill iso={date.iso} label={date.label} />;
    if (ref.startsWith(CONTEXTUAL_PR_REF_PREFIX)) {
      const pr = contextualPrReference(ref, pathCtx, mention);
      if (pr !== null) return pr;
    }
    const run = parseDeployRunRef(ref);
    if (run) return <EntityIdPill type="deploy" id={run.id} mention={mention} fallback={<>{run.label}</>} />;
    return <EntityIdPill shortId={ref} mention={mention} />;
  }
  // A file mention remarkEntityIds turned into a /files?path= link: re-resolve
  // it here, where the conversation's working directory is in context.
  const fileRef = parseFilePathHref(href);
  if (fileRef) return <FilePathLink path={fileRef.path} line={fileRef.line} column={fileRef.column}>{children}</FilePathLink>;
  if (href?.startsWith("mention://")) {
    const name = decodeURIComponent(href.slice(10));
    return (
      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded text-meta font-medium leading-[1.4] bg-sol-blue/10 text-sol-blue border border-sol-blue/20 align-baseline">
        @{name}
      </span>
    );
  }
  // A tracker's issue (GitHub, Linear, Jira, Basecamp): its logo and its name.
  // The address is read before the words: a Jira key (`SD-12`) can look like one of our ids.
  const issue = parseIssueLink(href);
  if (issue) return <MessageIssueLink issue={issue} href={href}>{children}</MessageIssueLink>;
  const text = typeof children === "string" ? children : Array.isArray(children) ? children.map(String).join("") : String(children ?? "");
  // Docs have no short id, so a doc reference carries "doc:<convexId>" in the
  // link text (the entity:// href is stripped by react-markdown's url
  // sanitizer). This is the markdown twin of the entity:// branch above.
  if (text.startsWith("doc:") && text.length > 4) {
    return <EntityIdPill type="doc" id={text.slice(4)} mention={mention} />;
  }
  // A mod object's text payload (`obj:bug-14`), same convention.
  if (text.startsWith(OBJECT_REF_PREFIX) && text.length > OBJECT_REF_PREFIX.length) {
    return <ModObjectPill shortId={text.slice(OBJECT_REF_PREFIX.length)} />;
  }
  // A connected app's view in running text (`view:<ref>`), same convention.
  if (text.startsWith("view:")) {
    const view = productViewLink(text, false);
    if (view) return view;
  }
  // A message reference's text payload (`msg:<token or id>`), same convention.
  if (text.startsWith(MESSAGE_REF_PREFIX) && text.length > MESSAGE_REF_PREFIX.length) {
    return <SharedMessagePill refId={text} />;
  }
  // A date pill's text payload (`date:<iso>|<label>`), same stripped-href
  // convention as doc refs above.
  {
    const date = parseDateRef(text);
    if (date) return <DatePill iso={date.iso} label={date.label} />;
  }
  // A pull request named by number alone (`pr:#N|<as written>`), same
  // convention: completed from the conversation's repository, or the text back.
  if (text.startsWith(CONTEXTUAL_PR_REF_PREFIX)) {
    const pr = contextualPrReference(text, pathCtx, mention);
    if (pr !== null) return pr;
  }
  // A run named by its bare id (`deployrun:<id>|<as written>`): the deploy it carried, else the words as written.
  {
    const run = parseDeployRunRef(text);
    if (run) return <EntityIdPill type="deploy" id={run.id} mention={mention} fallback={<>{run.label}</>} />;
  }
  if (isEntityId(text)) {
    // Fallback preserves the original link for a Convex-shaped id that turns
    // out not to be one of our entities. An entity:// href arrives stripped
    // (empty), and an anchor with no href opens a blank tab, so that case
    // degrades to the plain text instead.
    return (
      <EntityIdPill
        shortId={text}
        mention={mention}
        to={callPart}
        copyAs={callPart ? publicUrl(callPart) : undefined}
        fallback={href ? <a href={href} target="_blank" rel="noopener noreferrer" {...props}>{children}</a> : <>{children}</>}
      />
    );
  }
  // A conversation URL with a #msg- fragment and the author's own words
  // ("See the conversation") is a jump, not a session pill. parseEntityUrl
  // drops the hash, so this has to win first. Bare URLs are promoted to a
  // message card by remarkEntityIds; custom text stays the words they wrote.
  const msgRef = parseMessageRefUrl(href);
  if (msgRef?.kind === "message") {
    const session = parseEntityUrl(href);
    if (session?.type === "session") {
      return (
        <MessageDeepLink conversationId={session.id} messageId={msgRef.id} className={(props as any).className}>
          {children}
        </MessageDeepLink>
      );
    }
  }
  // A pasted/linked codecast object URL (e.g. https://codecast.sh/tasks/<id>)
  // becomes a rich, in-app pill instead of an external link.
  // A chat role mention (`@handle`, mention-role below) is a link to the
  // role's sheet too, but it keeps the chip chat draws for it.
  const roleMention = typeof (props as any).className === "string" && (props as any).className.includes("mention-role");
  // A link carrying its share token is the same pill, opening through the token.
  const entityRef: { type: EntityType; id: string; to?: string } | null = roleMention ? null : parseEntityUrl(href) ?? parseSharedEntityUrl(href);
  if (entityRef) {
    // A GitHub pull request or commit URL is the same object as its codecast
    // page, so it renders as that pill and opens there. A URL leaves no doubt
    // about what it names, so the pill stands even before codecast holds the
    // row (no installation yet, not synced): it reads as the author's own link
    // text, or the `owner/repo#N` reference, and the page it opens offers the
    // GitHub link when the row is missing.
    const repoObject = entityRef.type === "pr" || entityRef.type === "commit";
    const part = entityRef.type === "call" ? callPartDeepHref(href, entityRef.id) : null;
    const to = repoObject ? repoObjectDeepHref(href) ?? undefined : part ?? entityRef.to;
    return (
      <EntityIdPill
        type={entityRef.type}
        id={entityRef.id}
        mention={mention}
        certain={repoObject}
        label={repoObject && text && text !== href ? text : undefined}
        to={to}
        // A link that carries a share token or a place inside the object copies whole.
        copyAs={to ? publicUrl(href) : undefined}
      />
    );
  }
  // A GitHub Actions run that carries a deploy reads as the deploy's pill and
  // opens its page (the hover keeps the run's link). Most runs are CI, not
  // deploys: those, and any run before codecast answers, stay the link.
  if (actionsRunKey(href)) {
    return <EntityIdPill type="deploy" id={href} mention={mention} fallback={<a href={href} target="_blank" rel="noopener noreferrer" {...props}>{children}</a>} />;
  }
  // A publish URL inside a sentence: a compact titled pill. The block-embed
  // case (URL alone on its line) never reaches here — remarkEntityIds hoists
  // it into an embed:// link first.
  const page = parsePublishedPageUrl(href);
  if (page) {
    return <PublishedPagePill slug={page.slug} href={href} label={text && text !== href ? text : undefined} />;
  }
  const claude = parseClaudeArtifactUrl(href);
  if (claude) {
    return <ClaudeArtifactPill id={claude.id} href={href} label={text && text !== href ? text : undefined} />;
  }
  // A GitHub link to a place in a repository — a file, a tree, a compare, the
  // repository itself — opens the codecast page for it, in this window.
  const internal = githubLocationHref(href);
  if (internal) {
    return <Link href={internal} className={(props as any).className}>{children}</Link>;
  }
  // A chat role pill (org-staffing.md S13) wears the role's face: the pill
  // carries the handle, so the default-for-the-handle avatar is drawn inline
  // before the "@handle" text (a chosen key would need the roles slice, which
  // chat does not load — the default reads the same family). The class is the
  // marker the mention plugin stamps.
  if (typeof href === "string" && href.startsWith("/") && !href.startsWith("//") && typeof (props as any).className === "string" && (props as any).className.includes("mention-role")) {
    const roleText = typeof children === "string" ? children : Array.isArray(children) ? children.map(String).join("") : String(children ?? "");
    const roleHandle = roleText.replace(/^@/, "").trim();
    const pill = (
      <Link href={href} {...props} title={roleShortIdOf(href) ? undefined : (props as any).title}>
        {roleHandle && <RoleFace role={{ handle: roleHandle }} size={13} className="align-middle mr-0.5 -mt-[1px]" />}
        {children}
      </Link>
    );
    return withRoleHover(href, roleHandle, pill);
  }
  // A relative href names one of our own routes (a role pill's /org/<or-N>):
  // it navigates in this window, never a new tab. So does a full codecast URL
  // for a route inside the app (https://codecast.sh/org?proposal=op-19); a
  // new tab there is the system browser on desktop. Marketing and public
  // pages stay ordinary links. A link to a role opens the role's card on
  // hover, the way its mention does.
  const ownPath = inAppPath(href);
  if (ownPath) {
    return withRoleHover(ownPath, "", <Link href={ownPath} {...props}>{children}</Link>);
  }
  // A dev server an agent printed: the one external link people want to LOOK
  // at rather than leave for, so it opens as a pane (lib/browserPaneLinks).
  const loopback = loopbackLinkUrl(href);
  if (loopback) {
    return <LoopbackUrlPill url={loopback} label={text && text !== href ? text : undefined} />;
  }
  return <a href={href} target="_blank" rel="noopener noreferrer" {...props}>{children}</a>;
}

/** The role a relative link names (`/org/or-7`), if it names one. */
function roleShortIdOf(href: string): string | null {
  return /^\/org\/(or-\d+)(?:[/?#]|$)/.exec(href)?.[1] ?? null;
}

/** Wherever prose names a role, what it looks after is one hover away
 *  (org-roles-run-work.md R3). The link knows only the id and perhaps the
 *  handle; the card fills in the rest from the store or `org.roleCard`. */
function withRoleHover(href: string, handle: string, node: React.ReactElement): React.ReactElement {
  const shortId = roleShortIdOf(href);
  if (!shortId) return node;
  return <RoleHoverCard role={{ short_id: shortId, name: handle ? `@${handle}` : shortId, handle }} triggerClassName="inline">{node}</RoleHoverCard>;
}

function genericTitle(entity: any): string {
  return entity.display_title || entity.title || entity.name || entity.short_id || "Untitled";
}

// Doc hover shows a real peek at the document body, not just metadata — a
// multi-line plain-text preview with paragraph shape, faded out at the bottom.
function DocHoverContent({ doc }: { doc: any }) {
  const preview = docContentPreview(doc.content);
  const typeLabel = doc.doc_type ? doc.doc_type.charAt(0).toUpperCase() + doc.doc_type.slice(1) : "Doc";

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <FileText className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-sol-green" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug">{genericTitle(doc)}</div>
          <div className="flex items-center gap-2 mt-1">
            <span className="text-meta font-medium text-sol-green">{typeLabel}</span>
            {doc.created_at && (
              <>
                <span className="text-sol-text-dim/60">·</span>
                <DocDates doc={doc} variant="full" className="text-meta text-sol-text-muted" />
              </>
            )}
          </div>
        </div>
      </div>

      {preview && (
        <div className="relative pl-[22px] max-h-44 overflow-hidden">
          <p className="text-meta text-sol-text-muted leading-relaxed whitespace-pre-line">{preview}</p>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-sol-bg to-transparent" />
        </div>
      )}

      <div className="flex items-center justify-end pt-1 border-t border-sol-border/40">
        <span className="text-meta text-sol-text-dim inline-flex items-center gap-0.5">
          Open <ArrowUpRight className="w-2.5 h-2.5" />
        </span>
      </div>
    </div>
  );
}

/** A call: its title and state, then the frame a moment reference names
 *  (`cl-42@12:34`), the words a turns reference names, or the summary when
 *  it names the whole call. */
function CallHoverContent({ call, rawId }: { call: any; rawId: string }) {
  const moment = parseCallRef(rawId)?.at_ms != null;
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <Phone className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-sol-red" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug">{call.title || call.short_id || "Call"}</div>
          <CardMetaLine type="call" entity={call} />
        </div>
      </div>
      {moment ? (
        <div className="overflow-hidden rounded-md">
          <CallMomentPicture rawId={rawId} entity={call} served />
        </div>
      ) : call.turns ? (
        <div className="max-h-48 overflow-hidden pl-[22px]">
          <CallTurns call={call} limit={3} />
        </div>
      ) : call.summary ? (
        <p className="text-meta text-sol-text-muted line-clamp-3 leading-relaxed pl-[22px]">
          {stripMarkdown(call.summary).slice(0, 300)}
        </p>
      ) : null}
    </div>
  );
}

function GenericHoverContent({ entity, type }: { entity: any; type: EntityType }) {
  const Icon = type === "doc" ? FileText : Folder;
  const summary = entity.description || entity.goal || entity.summary;
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <Icon className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-sol-text-muted" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text leading-snug">{genericTitle(entity)}</div>
          <span className="text-meta font-medium text-sol-text-dim">{TYPE_LABEL[type]}</span>
        </div>
      </div>
      {summary && (
        <p className="text-meta text-sol-text-muted line-clamp-2 leading-relaxed pl-[22px]">
          {stripMarkdown(summary).slice(0, 200)}
        </p>
      )}
      <div className="flex items-center justify-end pt-1 border-t border-sol-border/40">
        <span className="text-meta text-sol-text-dim inline-flex items-center gap-0.5">
          Open <ArrowUpRight className="w-2.5 h-2.5" />
        </span>
      </div>
    </div>
  );
}


/** Where a mention sits in its message: its ordinal, whether the author
 *  wrote the name out (`@[Title id]`), and a possessive glued to it.
 *  Stamped by remarkEntityIds. */
export type MentionInfo = { nth?: number; named?: boolean; suffix?: string };


export function EntityIdPill({
  shortId,
  type: typeProp,
  id: idProp,
  fallback,
  mention,
  compact: compactProp,
  certain = false,
  label: labelProp,
  to,
  copyAs,
  wide = false,
  bare = false,
  undimmed = false,
  idLabel,
  was,
  asTask = false,
}: {
  shortId?: string;
  type?: EntityType;
  id?: string;
  fallback?: React.ReactNode;
  mention?: MentionInfo;
  /** Force the short-name form (a surface too narrow for a title). */
  compact?: boolean;
  /** A reference on a line of its own (a task page's blocker list): the whole
   *  name, cut by the line's width rather than a character count. */
  wide?: boolean;
  /** The reference certainly names a pull request or commit — it came from a
   *  URL, or from a number in a conversation bound to the repository — so it
   *  wears the pill even before codecast holds the row. A bare
   *  `owner/repo#12` in prose is not certain: it is also the shape of a file
   *  path with a line hash, so it stays text until the row is in hand. */
  certain?: boolean;
  /** What the reference reads as until the row resolves (the text as written);
   *  the object's title still wins once it is in hand. */
  label?: string;
  /** Where the pill opens, when the reference named a place inside the
   *  object (a pull request's file view, a line in it) rather than the
   *  object itself. */
  to?: string;
  /** What a copy of the pill takes, when its own reference would lose something (lib/copyRefs). */
  copyAs?: string;
  /** The pill without the state it says on the line ("not live yet"): a surface whose row already says where the
   *  object stands (a Deploys queue). Its hover card still says it. */
  bare?: boolean;
  /** A merged pull request at full colour, not dimmed as settled: a list where every one is merged (a Deploys board). */
  undimmed?: boolean;
  /** The task that used to name this change (its run's carrier), which the reference still says; the hover card says so. */
  was?: string;
  /** The task itself, though it carried a change's run: that change is not one this reader can see. */
  asTask?: boolean;
  /** Read as this ID whatever the object is titled or whoever the session is (a column of IDs); the hover card says the rest. */
  idLabel?: string;
}) {
  // All resolution — type sniffing/server resolve, webGet queries, the
  // local-first store seed, label and route — is the shared hook.
  const rawRef = (idProp ?? shortId ?? "").trim();
  const resolution = useEntityResolution(rawRef, typeProp);
  const { rawId, type, entity, status, served, denied } = resolution;
  // A surface with its own page for a task (/line's problem page) keeps the link inside it (taskHrefContext).
  const taskPlace = useTaskPlace();
  const href = to ?? (type === "task" && taskPlace ? taskPlace((entity as { short_id?: string } | null)?.short_id ?? rawRef) : null) ?? resolution.href;
  const label = !entity && labelProp ? labelProp : resolution.label;
  const fullLabel = !entity && labelProp ? labelProp : resolution.fullLabel;
  const shortLabel = !entity && labelProp ? labelProp : resolution.shortLabel;
  // A reader needs the title once. A repeat mention in the same message — or
  // a mention of an object the surrounding chrome already named (the sender
  // of a "message from" card) — shows the object's short NAME instead, so
  // prose that names one session four times reads as a sentence, not a wall
  // of titles. An author who spelled the name out (`@[Title id]`) always gets
  // the full form: they asked for the name in the sentence.
  const establishedByRaw = useIsEstablishedRef(rawId);
  const establishedByShortId = useIsEstablishedRef(entity?.short_id);
  const established = establishedByRaw || establishedByShortId;
  const compact = compactProp ?? (!mention?.named && ((mention?.nth ?? 1) > 1 || established));
  const refLabel = compact ? shortLabel : label;
  const isTask = type === "task";
  const isPlan = type === "plan";
  const isSession = type === "session";
  const isTrigger = type === "trigger";
  const isPr = type === "pr";
  const isCommit = type === "commit";
  const isChange = type === "change";
  const repoRef = isPr || isCommit ? parseRepoObjectId(rawId) : null;
  const githubHref = repoRef ? repoObjectGitHubUrl(repoRef) : null;

  // The app's one hover card timing (ui/HoverCard): the pill keeps its own
  // anchor markup for the reveal band, so it uses the hook rather than the wrapper.
  const { open: hoverOpen, setOpen: setHoverOpen, openSoon, closeSoon, closeNow, cancel: cancelHover } = useHoverCard();

  // A task pill's icon is the StatusCircle at the task's status, in the
  // status's own color — the pill chrome stays one consistent task color
  // (violet) while the disc's fill and tint say where the work stands.
  //
  // Resolved unconditionally, because it is also the LAST branch of the icon
  // chain below, and that branch catches more than tasks: a reference whose
  // type is still null (a Convex id waiting on resolveIdType, or one belonging
  // to no entity table) lands there too. Those renders are thrown away by the
  // `!type` guard further down, but the guard sits below the hooks and so runs
  // after this — every value it protects has to stand on its own until then.
  const taskV = taskVisual(status);
  const decisionV = DECISION_STATE[status ?? "pending"] ?? DECISION_STATE.pending;
  const decisionSettled = type === "decision" && (status ?? "pending") !== "pending";
  // A deploy wears its state: glyph and chrome say live, going out or failed before a word is read.
  const deployV = type === "deploy" && entity ? deployLook(entity, Date.now()) : null;
  // A merged pull request or a commit carries how far it has gone toward production, on its hover card.
  const cardReach = entity && ((isPr && entity.state === "merged") || isCommit) ? repoObjectRefOf(type!, entity, 40) : null;
  // A pull request wears its chips' face (lib/prStateGlyph): its life in the glyph, what it waits on after its name.
  const prFace = usePrFace(isPr ? entity : null, { reach: !bare });
  const PrAfter = bare ? undefined : prFace?.After;
  // A pull request's wait or a commit's change follows its name, so its title is cut to keep it on the line; a bare one keeps its whole title, and a change's wraps.
  const saysState = !bare && !!entity && (isCommit || isChange || !!PrAfter);
  // An answered decision and a settled pull request dim alike; a list of nothing but merged ones (a Deploys board) keeps them bright.
  const changeSettled = useMemo(() => isChange && !!entity && changeOver(entity), [isChange, entity]);
  // A change that is over steps back in muted ink instead: its title and track are read long after it ended.
  const settled = decisionSettled || (!!prFace?.settled && !undimmed);

  // Who a session IS (session-characters.md S3): once a session wears a
  // character or a role, the reference reads as that person — the face in
  // place of the generic session glyph, the character's name in place of the
  // title. The title is still one hover away, and on the label's tooltip, so
  // nothing is lost from a sentence that names four sessions.
  const prefs = useIdentityPrefs();
  const identity = isSession && entity ? sessionIdentity(entity, prefs) : null;
  const persona = identity && identity.kind !== "plain" ? identity : null;
  const pillLabel = idLabel ?? (persona ? persona.name : wide || (isChange && !compact) ? fullLabel : refLabel);
  const Icon = isSession
    ? MessageSquare
    : isPlan
      ? MapIcon
      : isTrigger
        ? Zap
        : type === "doc"
          ? FileText
          : type === "project"
            ? Folder
            : type === "initiative"
              ? Flag
            : type === "role"
              ? Hexagon
            : type === "person"
              ? UserRound
            : type === "proposal"
              ? Network
            : type === "decision"
              ? decisionV.icon
            : type === "call"
              ? Phone
            : type === "source"
              ? Radio
            : type === "replay"
              ? Film
            : type === "flow"
              ? Workflow
            : type === "priority"
              ? Target
            : deployV
              ? deployV.Icon
            : isPr
              ? prFace?.Pr ?? GitPullRequest
              : isCommit
                ? GitCommitHorizontal
              : isChange
                ? Diff
                : taskV.icon;
  const glyph = <Icon className={`w-[1em] h-[1em] block ${isTask ? taskV.color : type === "source" && status === "error" ? "text-sol-red" : deployV?.iconClass ?? ""}`} />;
  // The glyph's registered mark: a pill shows its object's title, never its
  // kind, so the kind's glyph (or its state's) is bare. Kinds the chain above
  // has no glyph for fall through to the task disc and stay unregistered. It is
  // quiet: the pill's hover card names the state, or the kind (`cardKind`).
  const markId = isTask
    ? taskStatusMarkId(status)
    : type === "decision"
      ? `decision.${status === "answered" ? "answered" : status === "dismissed" || status === "withdrawn" ? "dismissed" : "pending"}`
      : isPr
        ? prFace?.mark ?? "pr.open"
        : deployV
          ? deployMarkId(deployV.state, isRollback(entity))
          : type === "initiative"
            ? "entity.goal"
            : type && type !== "deploy" && PILL_KINDS.has(type)
              ? `entity.${type}`
              : null;
  // A kind's glyph says what the object is; the cards that don't already say it
  // carry the word, so the quiet glyph's meaning is one hover away.
  const cardKind = markId?.startsWith("entity.") && !(entity && KIND_IN_CARD.has(type!)) ? TYPE_LABEL[type!] : null;

  const colors = isSession
    ? "bg-sol-blue/[0.08] text-sol-blue hover:bg-sol-blue/[0.16]"
    : isPlan
      ? "bg-sol-cyan/[0.08] text-sol-cyan hover:bg-sol-cyan/[0.16]"
      : isTrigger
        ? "bg-sol-orange/[0.08] text-sol-orange hover:bg-sol-orange/[0.16]"
        : type === "doc"
          ? "bg-sol-green/[0.08] text-sol-green hover:bg-sol-green/[0.16]"
          : type === "project"
            ? "bg-sol-text-dim/[0.08] text-sol-text-muted hover:bg-sol-text-dim/[0.16]"
            // Health owns green, yellow and red, so an initiative is magenta.
            : type === "initiative"
              ? "bg-sol-magenta/[0.08] text-sol-magenta hover:bg-sol-magenta/[0.16]"
            // A role is the org's violet, as its chat mention is; a person
            // the green of a person mention in the editor.
            : type === "role"
              ? "bg-sol-violet/[0.08] text-sol-violet hover:bg-sol-violet/[0.16]"
            : type === "person"
              ? "bg-sol-green/[0.08] text-sol-green hover:bg-sol-green/[0.16]"
            // A proposal is the org page's violet, the colour of the ghosts it draws.
            : type === "proposal"
              ? "bg-sol-violet/[0.08] text-sol-violet hover:bg-sol-violet/[0.16]"
            // A decision wears the queue's yellow.
            : type === "decision"
              ? "bg-sol-yellow/[0.08] text-sol-yellow hover:bg-sol-yellow/[0.16]"
            : type === "call"
              ? "bg-sol-red/[0.08] text-sol-red hover:bg-sol-red/[0.16]"
            // A source wears the Ops orange, the colour of what wakes triggers.
            : type === "source"
              ? "bg-sol-orange/[0.08] text-sol-orange hover:bg-sol-orange/[0.16]"
            // A replay wears the magenta of the replay issues on Ops.
            : type === "replay"
              ? "bg-sol-magenta/[0.08] text-sol-magenta hover:bg-sol-magenta/[0.16]"
            // A flow wears the cyan of plans: both say the way the work goes, step by step.
            : type === "flow"
              ? "bg-sol-cyan/[0.08] text-sol-cyan hover:bg-sol-cyan/[0.16]"
            // A priority wears cyan, as its resolved pill does (components/priorities/PriorityRef).
            : type === "priority"
              ? "bg-sol-cyan/10 text-sol-cyan hover:bg-sol-cyan/[0.16]"
            : deployV
              ? deployV.chrome
            : isPr
              ? "bg-sol-green/[0.08] text-sol-green hover:bg-sol-green/[0.16]"
              : isCommit
                ? "bg-sol-yellow/[0.08] text-sol-yellow hover:bg-sol-yellow/[0.16]"
              : isChange
                ? denied || (changeSettled && !undimmed) ? "bg-sol-text-dim/[0.08] text-sol-text-muted hover:bg-sol-text-dim/[0.16]" : "bg-sol-cyan/[0.08] text-sol-cyan hover:bg-sol-cyan/[0.16]"
                : "bg-sol-violet/[0.08] text-sol-violet hover:bg-sol-violet/[0.16]";


  // Session pills route through the same open-resolution as every other linked
  // session (useOpenLinkedSession): the conversation takes the stage, and on
  // the inbox it becomes the current selection. Plain left-click only — modified
  // clicks and unresolved entities keep the href's full-page navigation.
  const openLinkedSession = useOpenLinkedSession();
  const handleOpen = useCallback(
    (e: React.MouseEvent) => {
      closeNow();
      // A session read through its share link opens at its href, which presents the link.
      if (!isSession || !entity?._id || entity.share_token) return;
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      openLinkedSession(entity);
    },
    [closeNow, isSession, entity, openLinkedSession],
  );
  // The pill is split in two. The label is the link: a plain click opens the
  // object the way any reference does. The caret after it opens the object's
  // full page right here (the reveal band under this line) and clicks it
  // closed again. Without a reveal host the pill is only the link.
  const linkRef = useRef<HTMLAnchorElement>(null);
  const openLabel = type ? `Open ${TYPE_LABEL[type].toLowerCase()}` : "Open";
  const revealTarget = useMemo(
    () => ({ href, title: `${type ? TYPE_LABEL[type] : ""}: ${fullLabel}`, onOpen: handleOpen, openLabel }),
    [href, type, fullLabel, handleOpen, openLabel],
  );
  const { host: revealHost, open: revealOpen, toggle: toggleReveal } = useRevealRef(revealTarget, linkRef);
  const canReveal = revealHost && !!entity;
  const handleExpand = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      closeNow();
      toggleReveal();
    },
    [closeNow, toggleReveal],
  );
  // A session click takes the stage instead of routing. The href is still
  // real (cmd-click, copy link).
  const clickStaysHere = !!entity && isSession && !entity.share_token;

  // A reference to a Flows page in a workspace with Flows off stays the text
  // it was written as: a pill would open a page the person cannot otherwise
  // reach.
  const flowsOn = useWorkspaceFeature("line");
  const pageHidden = !flowsOn && !!href && /^\/(flows|line|trial)(\/|$|[?#])/.test(href);

  // Unknown id shape, or a Convex id that resolved to no entity table (message
  // id, random hash) — render the caller's original element, or the raw text.
  // Also the transient state while resolveIdType is in flight.
  const suffix = mention?.suffix;
  if (!type || pageHidden) return fallback !== undefined ? <>{fallback}{suffix}</> : <span><span className="modern:font-mono">{rawId}</span>{suffix}</span>;
  // A pull request or commit reference written as bare text wears a pill only
  // once its row is in hand. `owner/repo#12` is also the shape of a file path
  // with a line hash, and `owner/repo@1234567` of a version pin, so one that
  // names nothing codecast knows stays the text it was written as. A certain
  // reference (a URL, a number in a repository bound conversation) is exempt:
  // it pills and opens the codecast page, which handles a missing row itself.
  if ((isPr || isCommit) && !entity && !certain) return fallback !== undefined ? <>{fallback}</> : <span className="modern:font-mono">{rawId}</span>;
  // A GitHub Actions run is a deploy only once codecast says so; until then, and for every CI run, it stays its link.
  if (type === "deploy" && !entity && runRefKey(rawId)) return <>{fallback}</>;
  // A task that only carried a change's run draws as that change (changes.md CH11).
  if (isTask && entity?.carrier_of && !asTask) {
    const drawn = { mention, compact: compactProp, wide, bare, undimmed };
    return (
      <CarriedChange id={entity.carrier_of} fallback={<EntityIdPill shortId={rawRef} type="task" label={labelProp} to={to} copyAs={copyAs} idLabel={idLabel} asTask {...drawn} />}>
        {(change) => <EntityIdPill shortId={change.short_id} type="change" was={entity.short_id} idLabel={idLabel ? change.short_id : undefined} {...drawn} />}
      </CarriedChange>
    );
  }
  // A priority in hand is its own pill: the critical meter on the line, the card on hover, a sheet on a tap.
  if (type === "priority" && entity) return <PriorityPill row={entity} href={href} label={pillLabel} suffix={suffix} wide={wide} />;

  // Quiet chrome: the reference sits IN the sentence — same size as the
  // prose, no border, a faint tint of the type's color, the way a mention
  // reads in chat. The icon and the color say "this is an object"; the box
  // that used to say it was what turned a paragraph with four references
  // into a row of stamps.
  // A deploy's state is part of its name for a reader who cannot see the color.
  // A pill with a caret keeps it on its line: the caret never starts one.
  const KeepWithCaret = canReveal ? "span" : React.Fragment;
  // A plain reference (no state segment, not a full-width row) flows as
  // words do: its title wraps at the column edge like the prose around it,
  // instead of a box that jumps to a line of its own or stacks two lines
  // tall inside the sentence (ct-87448). `.entity-ref--flow` in globals.css.
  // A change flows too, its state held to its title's last word.
  const flows = !wide && (!saysState || isChange) && !deployV;
  const linkLabel = deployV ? `${fullLabel} · ${deployPillSuffix(entity, Date.now())}` : prFace ? `${fullLabel} · ${prFace.phrase}` : undefined;
  // A cut or shortened label keeps its whole title on the words, never around
  // the glyph (its mark), but not while the hover card is open: the browser's
  // tooltip, slower than the card, drew a second copy of the title over it.
  const labelTitle = !hoverOpen && (wide || (saysState && !isChange) || fullLabel !== pillLabel) ? fullLabel : undefined;
  return (
    <>
    <Popover open={hoverOpen} onOpenChange={setHoverOpen}>
      <KeepWithCaret {...(canReveal ? { className: "whitespace-nowrap" } : {})}>
      <PopoverAnchor asChild>
        <Link
          ref={linkRef}
          href={href}
          onClick={handleOpen}
          // While its band is open the full page is right below: no hover
          // card over it, and a stale timer never brings one back.
          onMouseEnter={revealOpen ? closeNow : openSoon}
          onMouseLeave={closeSoon}
          data-reveal-open={revealOpen ? "" : undefined}
          // A copy takes the reference, not the title (lib/copyRefs).
          data-copy-ref={copyAs ?? pillCopyRef(rawRef, type, (entity as { short_id?: string } | null)?.short_id)}
          className={`not-prose entity-ref${compact ? " entity-ref-compact" : ""}${canReveal ? " entity-ref--split" : ""}${flows ? " entity-ref--flow" : " whitespace-normal inline-flex items-center gap-[0.2em] leading-none"} px-[0.2em] rounded-[0.2em] text-[1em] font-medium ${revealOpen ? "underline" : "no-underline"} ${colors}${settled ? " opacity-60" : ""}${wide ? " min-w-0 max-w-full" : saysState && !flows ? (canReveal ? " max-w-[calc(100%-1.3em)]" : " max-w-full") : ""} transition-colors cursor-pointer align-baseline hover:underline decoration-current/40 underline-offset-2`}
          aria-label={linkLabel}
        >
          <span className="entity-ref__icon relative flex-shrink-0 opacity-80 inline-flex items-center">
            {persona && entity ? (
              <SessionFace row={entity} size="1em" />
            ) : type === "role" && entity?.handle ? (
              <RoleFace role={entity} size={13} className="block" />
            ) : type === "person" && entity ? (
              <AuthorAvatar name={entity.name} avatar={entity.image ?? entity.github_avatar_url} size="1em" />
            ) : isSession && (entity?.author_name || entity?.author_avatar) ? (
              <AuthorAvatar name={entity.author_name} avatar={entity.author_avatar} size="1em" />
            ) : (
              markId ? <Mark id={markId} quiet>{glyph}</Mark> : glyph
            )}
            {((isSession && status === "active") || (isTrigger && status === "running")) && (
              <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-sol-green" />
            )}
            {isTrigger && status === "paused" && entity && <PausedRunDot task={entity} className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-sol-green" />}
          </span>
          {/* The label, not the icon, gives the pill its baseline, so the
              text sits on the line with the words around it. */}
          {/* A box that carries its state cuts its title, so the state stays on the line with it. */}
          <span className={wide ? "self-baseline min-w-0 truncate leading-tight" : flows ? "entity-ref__label" : saysState ? "self-baseline min-w-0 max-w-[28ch] truncate leading-tight" : "self-baseline"} title={labelTitle}>{pillLabel}</span>
          {deployV && <DeployPillSuffix deploy={entity} />}
          {/* A pull request's wait in its glyph and color, as its chips draw it; a commit's change as the Branches page's track. */}
          {PrAfter && prFace ? (
            <Mark id={prFace.afterMark!} quiet>
              <PrAfter aria-hidden data-pr-state={prFace.state} className="self-center w-[0.9em] h-[0.9em] shrink-0" strokeWidth={2.5} style={{ color: accentVar(prFace.accent) }} />
            </Mark>
          ) : null}
          {saysState && isCommit ? <RefChangeSegment type="commit" entity={entity} /> : null}
          {saysState && isChange ? <ChangePillState change={entity} reading={!served && !resolution.failed} /> : null}
        </Link>
      </PopoverAnchor>
      {/* The other half of the pill: the caret opens the full page in a band
          under this line, and points up to fold it away again. A change's
          state already follows its name, so its caret stays out of the line
          until it is focused or open: its hover card has the press. */}
      {canReveal && (
        <button
          type="button"
          onClick={handleExpand}
          onMouseEnter={closeNow}
          aria-expanded={revealOpen}
          aria-label={revealOpen ? "Hide full page" : "Show full page here"}
          title={revealOpen ? "Hide full page" : "Show full page here"}
          className={`not-prose entity-ref__expand${isChange ? " entity-ref__expand--quiet" : ""} ${colors.split(" ").filter((c) => c.startsWith("text-")).join(" ")}${settled ? " opacity-60" : ""}`}
        >
          <ChevronDown aria-hidden className="entity-ref__caret" />
        </button>
      )}
      </KeepWithCaret>
      <PopoverContent
        className={`${type === "doc" || type === "task" || isChange || cardReach ? "w-96" : "w-80"} max-w-[calc(100vw-16px)] bg-sol-bg border border-sol-border shadow-xl p-0 relative`}
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        onMouseEnter={openSoon}
        onMouseLeave={closeSoon}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        {/* Invisible bridge over the offset gap to the pill: keeps the cursor
            "inside" the card while crossing it, so moving up to click never
            dismisses the popover. */}
        <span aria-hidden className="absolute inset-x-0 top-full h-2" />
        {cardKind ? <div data-card-kind className="px-3 pt-2 -mb-1.5 text-mark font-medium uppercase tracking-wide text-sol-text-dim">{cardKind}</div> : null}
        <HoverCardClose.Provider value={closeNow}>
        {/* A role's card is the one every place that names a role shows, a
            link of its own, so it is not wrapped in a second one. */}
        {type === "role" && entity ? <RoleHoverContent role={entity} onOpen={handleOpen} /> : isChange && entity ? <ChangeHoverContent change={entity} was={was} onOpen={handleOpen} /> : type === "deploy" && entity ? <DeployHoverContent deploy={entity} href={href} onOpen={handleOpen} showOpen={!canReveal} /> : (isPr || isCommit) && entity ? (
          // Its production rows are links of their own, so the card is links around them rather than inside one.
          <div className="p-3">
            {isPr
              ? <PullRequestHoverContent pr={entity} href={href} onOpen={handleOpen} production={cardReach ? <ProductionReach refId={cardReach} /> : null} showOpen={!canReveal} />
              : <CommitHoverContent commit={entity} href={href} onOpen={handleOpen} production={cardReach ? <ProductionReach refId={cardReach} /> : null} showOpen={!canReveal} />}
          </div>
        ) : type === "person" && entity ? <PersonHoverContent person={{ userId: entity._id ? String(entity._id) : null, handle: entity.github_username || entity.username || null, name: entity.name, image: entity.image ?? entity.github_avatar_url }} onOpen={handleOpen} /> : type === "initiative" && entity ? <GoalHoverContent goal={entity} onOpen={handleOpen} /> : <Link
          href={href}
          onClick={handleOpen}
          className="block p-3 no-underline cursor-pointer"
        >
          {entity ? (
            isTask ? <TaskHoverContent task={entity} />
            : isPlan ? <PlanHoverContent plan={entity} />
            : isSession ? <SessionHoverContent session={entity} />
            : isTrigger ? <TriggerHoverContent trigger={entity} />
            : type === "doc" ? <DocHoverContent doc={entity} />
            : type === "decision" ? <DecisionHoverContent decision={entity} />
            : type === "call" ? <CallHoverContent call={entity} rawId={rawId} />
            : type === "source" ? <SourceHoverContent source={entity} />
            : type === "replay" ? <ReplayHoverContent replay={entity} rawId={rawId} />
            : type === "flow" ? <FlowHoverContent flow={entity} />
            : <GenericHoverContent entity={entity} type={type} />
          ) : (isPr || isCommit) ? (
            <RepoObjectUnknownHoverContent rawId={rawId} served={served} />
          ) : isChange ? <ChangeUnread id={rawId.toLowerCase()} denied={denied} reading={!served && !resolution.failed} /> : (
            <div className="text-meta text-sol-text-dim">{pillLabel}</div>
          )}
        </Link>}
        {/* A repository object codecast holds no row for lives on GitHub; the
            band offers that instead of an inline page with nothing to show. */}
        {!entity && (isPr || isCommit) && githubHref && (
          <div className="border-t border-sol-border/60 px-3 py-1.5">
            <a
              href={githubHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-meta text-sol-text-muted hover:text-sol-text no-underline"
            >
              Open on GitHub <ArrowUpRight className="w-2.5 h-2.5" />
            </a>
          </div>
        )}
        {/* The card is the preview; this opens the full page in place, as the
            pill's caret does. */}
        {isTask && entity ? (
          <TaskCardBand task={entity} open={canReveal ? <RevealOpenLink href={href} label={openLabel} onOpen={handleOpen} variant="compact" /> : null} />
        ) : canReveal && (
          <div className="flex items-center justify-between gap-2 border-t border-sol-border/60 px-3 py-1.5 text-meta text-sol-text-dim">
            <button type="button" onClick={handleExpand} className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 hover:text-sol-text" data-open-here>
              <ChevronDown aria-hidden className="h-3 w-3 shrink-0" />
              <span className="truncate">Open here</span>
            </button>
            <RevealOpenLink href={href} label={openLabel} onOpen={handleOpen} variant="compact" />
          </div>
        )}
        </HoverCardClose.Provider>
      </PopoverContent>
    </Popover>
    {/* The possessive sits against the label, not a padding-width away. */}
    {suffix && <span className="-ml-[3px]">{suffix}</span>}
    </>
  );
}
