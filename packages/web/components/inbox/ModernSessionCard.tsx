import React, { useMemo, useState } from "react";
import Link from "next/link";
import { Star, Lock, Users } from "lucide-react";
import { withSafetyBlock, isClosedSession, isDimmed, isHostedAgentType, isClosedHidden, underOwnersModel } from "@codecast/shared/contracts";
import { SessionShipChip } from "../ship/SessionShipChip";
import { closedBackWords } from "@codecast/shared/contracts/closeKind";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { drawsNested, formatRowTime, sessionCardTitle } from "../../lib/sessionCard";
import { sessionCardSummary } from "../../lib/sessionSummary";
import { isHandoffFrom } from "../../lib/sessionHandoff";
import { threadStateView } from "../../lib/threadState";
import { formatModel } from "../../lib/conversationProcessor";
import { formatDateFull } from "../../lib/utils";
import { sessionIdentity } from "../../lib/sessionIdentity";
import { SESSION_STATUS, cardSectionOf, sessionStatusOf } from "../../lib/sessionStatus";
import { sessionCardLine } from "../../lib/sessionCardLine";
import { needsYouKind } from "../../lib/needsYouKind";
import { undeliveredLine } from "../../lib/machineWait";
import { animatedSetSessionRest } from "../../store/undoActions";
import { getProjectName, isFork, showsBlockedBadge, railRowPlacement } from "../../store/inboxStore";
import { useSessionCardDrag } from "../../hooks/useSessionCardDrag";
import { ImageLightbox } from "../ImageGallery";
import { ViewerFaces } from "../presence/ViewerFaces";
import { deviceDisplayName } from "../DeviceBadge";
import { Mark } from "../Mark";
import { cleanUserMessage } from "../sessionMessage";
import { formatAgentType } from "../AgentTypeIcon";
import { SessionAgentIcon } from "../SessionAgentIcon";
import { AnchorScopePill, HeadOfPeopleFace } from "../anchor/AnchorIdentity";
import { IdentityFace, SessionIdentityLine } from "../identity";
import { WorkspaceTile } from "../identity/WorkspaceTile";
import { SessionTaskChip } from "../work/SessionTaskChip";
import { BrowserPaneOfferGlyph } from "../browser/BrowserPaneOfferChip";
import { LinkedPrChips } from "../PrStatusChip";
import { badgeVariants } from "../ui/badge";
import { AssignedPingStrip, ForkCorner, SelectTick } from "./SessionCardParts";
import { ModernAuthorChip, ModernBranchChip, ModernCardToolbar, ModernCommentsChip, ModernFactChip, ModernLinkChip, ModernPinGlyph, ModernProjectChip, ModernFlowChip } from "./ModernCardParts";
import { SessionStatusMark, SessionStatusWord } from "./SessionStatusMark";
import { CoOwnerFaces } from "./CoOwnerFaces";
import type { SessionCardViewProps } from "./SessionCardView";
import { withOwnerShown } from "../../lib/withOwner";
import "./modernSessionCard.css";
import { PriorityRankChip } from "./PriorityRankChip";
import { useQueuedPlace } from "../../hooks/useWorkQueue";

// The inbox session card in the Modern style: the same props as SessionCardView
// (SessionCard chooses between them by the person's style), drawn for a glance.
//
//   1  agent mark · title ······························· time
//   2  status mark · Word · reason · the one line about the work
//   3  quiet chips: project, branch or PR, task, links, author, comments
//
// Line 2 is the status vocabulary (lib/sessionStatus): the word agrees with the
// section the card sits in. Line 3 shows only when there is something to show.
// Unread is a bar on the left edge and a heavier title; the open card is a tint
// and a hairline in the accent. Everything the Classic card drew that these
// three lines leave out is in a tooltip (the time's and the line's) or the
// card's context menu.

const SUB_ARROW = (
  <>
    <path strokeLinecap="round" strokeLinejoin="round" d="M6 4v12h12" />
    <path strokeLinecap="round" strokeLinejoin="round" d="M14 12l4 4-4 4" />
  </>
);

export function ModernSessionCardView({
  session: row,
  isActive,
  isParentActive,
  isSelected = false,
  selecting = false,
  onToggleSelect,
  isUnread,
  liveTitle,
  dimmed,
  isFavorite,
  mine,
  teamSession,
  answeredBy,
  sessionLabel,
  priorityRank,
  variant = "default",
  sectionStatus,
  forkColorKey,
  subRow,
  underParent = false,
  roleSessions = 0,
  roleAbove = null,
  now,
  chrome,
  liveness,
  viewerId,
  author,
  identity: identityProp,
  viewers,
  spawnedByTitle,
  withOwner: ownerLabel = null,
  coOwners = null,
  anchorIdentity,
  placeDevice,
  profile,
  thumbSrc,
  ship = null,
  activity = null,
  linkedPrs,
  onSelect,
  onClose,
  onPin,
  onRestore,
  onKill,
  onNavigateToSession,
  onCardContextMenu,
  onPickCharacter,
  onToggleFavorite,
  onOpenLabels,
  onFilterProject,
  onFilterLabel,
  onAckAssignment,
  onOpenComments,
  onOpenParent,
  onPaneDragStart,
  onDropFiles,
  workProject,
}: SessionCardViewProps) {
  const session = withSafetyBlock(row);
  const hosted = isHostedAgentType(session.agent_type);
  const spawnedById = session.spawned_by_conversation_id || null;
  const project = getProjectName(session.git_root, session.project_path);
  const isStashed = variant === "stashed";
  const isSetAside = isStashed || variant === "dismissed";
  const nested = drawsNested(session, subRow, underParent);
  const identity = identityProp ?? session;
  const isPersonified = sessionIdentity(identity, chrome.prefs).kind !== "plain";
  const displayTitle = liveTitle || sessionCardTitle(session);
  const isSlashCommand = displayTitle.startsWith("/");
  const isPendingSend = liveness.pendingSend;
  const blocked = showsBlockedBadge(session.pending_api_error, isPendingSend, liveness.blockedReviveAt, now);
  // The state: the section decides it for a top-level card (so the word agrees
  // with the header above it), a subagent standing as its own card included; a
  // row drawn under another card and a list with no sections read the row's
  // own placement, the verdict the rail would file it under.
  const section = nested ? null : cardSectionOf(variant, sectionStatus);
  const status = sessionStatusOf({
    row: session,
    section,
    placement: section ? null : railRowPlacement(session, now),
    now,
    live: { pendingSend: isPendingSend, blocked, stopped: !!liveness.stopped, asking: !!liveness.asking || !!liveness.asksOk },
    hosted,
    // Drawn under its parent's card, where the nesting site says so: a child
    // standing as its own card (an escalated wait, open while its parent is
    // off the list) reads its section.
    nested: nested && underParent,
    activity,
  });
  const meta = SESSION_STATUS[status];
  const stateView = threadStateView(session, session.message_count, now, status === "needs_you" ? "blocked" : undefined);
  // Under the owners model a wait its agent owner answers says who has it.
  const shown = withOwnerShown(ownerLabel, status === "working" || status === "dormant", isPendingSend);
  const withOwner = shown ? `With ${shown}` : null;
  const queuedPlace = useQueuedPlace(session._id);
  const line = sessionCardLine({
    row: session,
    status,
    now,
    live: { pendingSend: isPendingSend, blocked, asking: liveness.asking, restarting: liveness.restarting && !liveness.isLive, asksOk: liveness.asksOk, stoppedKind: liveness.stopped ?? null },
    stateLine: stateView?.cardLine,
    summary: sessionCardSummary(session),
    prompt: cleanUserMessage(session.last_user_message),
    draft: liveness.draft,
    hosted,
    closedBack: isStashed && isClosedHidden(session) ? closedBackWords(session) : undefined,
    queuedPlace,
  });
  // The mark already says the state (and the section header above agrees), so
  // line 2 spells it out only when the word adds something: who holds the
  // wait, or a line with nothing else on it.
  const statusWordShown = !!withOwner || (!line.reason && !line.text);
  // A Needs You card that asked for nothing can be filed under Done. Done on
  // the same row stops the agent; this one leaves it running.
  const fileDone = status === "needs_you" && needsYouKind(session, {
    asksOk: liveness.asksOk,
    asking: liveness.asking,
    undelivered: !!undeliveredLine(session, now),
  }) === "replied";

  const [thumbZoom, setThumbZoom] = useState(false);
  const [thumbBroken, setThumbBroken] = useState(false);
  useWatchEffect(() => setThumbBroken(false), [session.image_preview_url]);
  const hasThumb = !!thumbSrc && !thumbBroken;

  // A teammate's session is read-only here: the actions write global fields.
  const isForeignSession = useMemo(() => {
    if (!viewerId || !session.user_id) return false;
    if (session.user_id === viewerId) return false;
    if (session.owned_by_me) return false;
    if (session.owner_user_id && session.owner_user_id === viewerId) return false;
    return true;
  }, [viewerId, session.user_id, session.owned_by_me, session.owner_user_id]);
  const { isDragOver, isDraggingCard, props: dragProps } = useSessionCardDrag({
    sessionId: session._id,
    title: displayTitle,
    project,
    onPaneDragStart,
    onDropFiles,
  });

  const time = formatRowTime(session.updated_at, hosted);
  const agentWord = formatAgentType(session.agent_type || "claude_code");
  // The facts the Classic card drew as chips and counts, said on the time.
  const details = [
    session.updated_at ? `Updated ${formatDateFull(session.updated_at)}` : null,
    session.message_count > 0 ? `${session.message_count} message${session.message_count === 1 ? "" : "s"}` : null,
    `${agentWord}${session.model ? ` · ${formatModel(session.model)}` : ""}`,
    isFork(session) ? "Fork" : null,
    session.active_plan && session.active_task ? `Plan: ${session.active_plan.title}` : null,
    // An error on a row whose state is not Error (a working agent that logged
    // one), and a worker's merge back outside Done.
    session.session_error && status !== "error" ? `Error: ${session.session_error}` : null,
    session.merge_back && status !== "done" ? `Merge back: ${session.merge_back.state}` : null,
    viewers.length > 0 ? `Open now: ${viewers.map((v: any) => v.name || v.email || "teammate").join(", ")}` : null,
  ].filter(Boolean).join("\n");
  const lineTitle = [line.reasonTitle, line.text, ...line.rest].filter(Boolean).join("\n") || meta.meaning;
  const unread = !!isUnread && !isActive;
  const expanded = isActive && !nested;
  const chipClass = `${badgeVariants({ variant: "neutral" })} min-w-0 max-w-[14rem] overflow-hidden`;

  // Line 3, left to right: what gives way first to what stays.
  const device = chrome.showDeviceIcon !== false && placeDevice
    ? { d: placeDevice, name: deviceDisplayName(placeDevice), title: placeDevice.is_remote ? `Runs in the cloud on ${deviceDisplayName(placeDevice)}` : `Runs on ${deviceDisplayName(placeDevice)}, not this machine` }
    : null;
  const chips: React.ReactNode[] = [];
  // On a Shipping or Sleeping row nothing asks for the eye, so the rank is a
  // neutral reference; a Shipping row drops its workspace's mark, which can be
  // a rocket that would read as the section's own.
  const quietRank = status === "shipping" || status === "dormant";
  const rankChip = priorityRank ? <PriorityRankChip key="priority" rank={priorityRank} sessionId={session._id} neutral={quietRank} workspaceMark={status !== "shipping"} /> : null;
  if (rankChip) chips.push(rankChip);
  if (!nested) {
    chips.push(
      <ModernProjectChip
        key="project"
        project={project}
        label={sessionLabel}
        directory={session.git_root || session.project_path}
        workProject={workProject}
        device={device}
        onFilterProject={onFilterProject && ((e) => onFilterProject(session, e))}
        onFilterLabel={onFilterLabel && ((e) => onFilterLabel(session, e))}
        className="shrink-[1000] min-w-[3rem]"
      />,
    );
  }
  if (session.flow_run_id) chips.push(<ModernFlowChip key="flow" runId={session.flow_run_id} name={session.flow_name} className="shrink-[200]" />);
  if (!ship) {
    chips.push(<ModernBranchChip key="branch" session={session} showBranch={chrome.showBranchPill} className="shrink-[100] min-w-[3rem]" />);
  }
  if (linkedPrs?.length) chips.push(<LinkedPrChips key="prs" prs={linkedPrs} shepherdedId={ship ? null : session.pr_status?.pr_id} max={1} className="shrink-0" />);
  if (session.active_task) {
    chips.push(<SessionTaskChip key="task" task={session.active_task} className={`${chipClass} shrink-[10] min-w-[3rem]`} />);
  } else if (session.active_plan) {
    chips.push(<ModernFactChip key="plan" kind="plan" title={session.active_plan.title} className="shrink-[10] min-w-[3rem]"><span className="truncate">{session.active_plan.title}</span></ModernFactChip>);
  }
  // A nested row sits under the session that spawned it; the link would point up one row.
  // Under the owners model a spawner is a peer, never a parent: link back only to a handoff's source.
  const handoff = !!spawnedById && isHandoffFrom(session, spawnedById);
  if (spawnedById && !nested && (handoff || !underOwnersModel(session))) {
    chips.push(<ModernLinkChip key="parent" kind="parent" label={spawnedByTitle || "parent session"} title={handoff ? "Handed off from this session; open it" : "Spawned by this session; open it"} onOpen={() => onOpenParent?.(spawnedById)} className="shrink-[10] min-w-[3rem]" />);
  }
  if (session.implementation_session) {
    const impl = session.implementation_session;
    chips.push(<ModernLinkChip key="impl" kind="implementation" label={sessionCardTitle(impl)} title="The session implementing this plan; open it" onOpen={() => onNavigateToSession?.(impl._id)} className="shrink-[10] min-w-[3rem]" />);
  }
  if (roleSessions > 0 && session.role?.short_id) {
    chips.push(<ModernLinkChip key="role" kind="role" label={`${roleSessions} ${roleSessions === 1 ? "session" : "sessions"}`} title="Sessions under this role; its page lists them" href={`/org/${session.role.short_id}`} className="shrink-[10]" />);
  }
  if (session.is_anchor && anchorIdentity) {
    chips.push(<ModernFactChip key="anchor" kind="anchor" className="shrink-[10]"><AnchorScopePill anchor={anchorIdentity} quiet className="min-w-0" /></ModernFactChip>);
  }
  if (session.workflow_run_id && !session.is_workflow_sub && session.workflow_run_status === "paused") {
    chips.push(<ModernFactChip key="gate" kind="gate" accent="magenta" title="The workflow is paused at a gate" className="shrink-0">Gate</ModernFactChip>);
  }
  if (author && !nested) chips.push(<ModernAuthorChip key="author" author={author} prefs={chrome.prefs} className="shrink min-w-[2.5rem]" />);
  if (viewers.length > 0) chips.push(<ViewerFaces key="viewers" members={viewers} size={16} max={3} className="shrink-0" />);
  chips.push(<ModernCommentsChip key="comments" session={session} viewerId={viewerId} onOpenComments={onOpenComments} />);

  const lead = nested ? (
    <Mark id={subRow === "trigger" ? "inbox.trigger_run" : roleAbove ? "inbox.reports_to" : "inbox.spawned"} hint={roleAbove ? `@${roleAbove.handle}` : undefined}>
      <svg className={`w-3.5 h-3.5 ${subRow === "trigger" ? "text-sol-amber" : "text-sol-violet"}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.4} role="img" aria-label={subRow === "trigger" ? "Trigger session" : roleAbove ? `Reports to @${roleAbove.handle}` : subRow === "worker" ? "Worker" : "Subagent"}>
        {SUB_ARROW}
      </svg>
    </Mark>
  ) : isPersonified ? (
    <IdentityFace
      prefs={chrome.prefs}
      row={identity as typeof session}
      size={20}
      onPick={(e) => onPickCharacter?.(session, e)}
      side="bottom"
      align="start"
      badge={chrome.showAgentIcon ? <SessionAgentIcon row={session} profile={profile} className="w-full h-full p-[1px]" /> : undefined}
    />
  ) : session.is_anchor ? (
    <span className="flex items-center" title="The workspace's agent"><HeadOfPeopleFace size={16} /></span>
  ) : (
    // The session's mark: a tile in its workspace's colour with the agent
    // inside, so a long list of sessions sorts by eye (WorkspaceTile).
    <WorkspaceTile row={session} size={20} showAgent={chrome.showAgentIcon} profile={profile} />
  );

  const pinnable = !isForeignSession && !isSetAside;
  // A row that draws the live toolbar (pin, label, close) is a target for
  // its chords (data-row-verbs, lib/hoverTarget).
  const drawsRowVerbs = !isForeignSession && !isSetAside && !onRestore && !!(onPin || onOpenLabels || onClose);
  return (
    <div
      data-session-id={session._id}
      data-row-verbs={drawsRowVerbs ? session._id : undefined}
      data-active={isActive ? "true" : undefined}
      data-selected={isSelected ? "true" : undefined}
      data-mc={nested ? "nested" : "card"}
      data-mc-status={status}
      data-mc-unread={unread ? "true" : undefined}
      data-mc-dimmed={dimmed && !isActive ? "true" : undefined}
      {...dragProps}
      onContextMenu={onCardContextMenu ? (e) => onCardContextMenu(e, session, isForeignSession) : undefined}
      className={`group relative overflow-hidden transition-[opacity,background-color] duration-150 ${isDraggingCard ? "opacity-35" : ""} ${isDragOver ? "outline outline-1 -outline-offset-1 outline-[color:var(--sol-cyan)]" : ""} ${isSetAside ? "mc-set-aside" : ""} ${isParentActive && !isActive ? "mc-parent-active" : ""} ${session.assigned_ping ? "mc-handoff" : ""}`}
    >
      {forkColorKey && <ForkCorner colorKey={forkColorKey} />}
      {unread && <span data-mc-unread-bar aria-hidden className="absolute left-0 top-2 bottom-2 w-[2px] rounded-r-full bg-sol-cyan" />}
      <SelectTick sessionId={session._id} isSelected={isSelected} selecting={selecting} onToggle={onToggleSelect} />
      <div
        role="button"
        tabIndex={0}
        aria-label={`${displayTitle}, ${withOwner ?? meta.word}${line.reason ? `, ${line.reason}` : ""}${time ? `, ${time}` : ""}`}
        onClick={(e) => onSelect(session, e)}
        onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(session); } }}
        className={`block w-full cursor-pointer text-left ${nested ? "py-1.5 pl-6 pr-3" : "py-2 pl-3 pr-3"} outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--focus-ring)]`}
      >
        <div data-mc-line1 className="flex min-w-0 items-center gap-2">
          <span data-mc-lead className="flex h-5 w-5 shrink-0 items-center justify-center">
            <span data-mc-agent className="flex items-center">{lead}</span>
            <span data-mc-lead-status className="hidden"><SessionStatusMark status={status} /></span>
          </span>
          <SessionIdentityLine
            prefs={chrome.prefs}
            row={identity}
            title={displayTitle}
            className={`min-w-0 flex-1 ${nested ? "text-ui" : "text-body"} text-sol-text`}
            nameClassName={unread ? "font-semibold" : "font-medium"}
            titleClassName={`${unread ? "font-semibold" : isSetAside ? "font-normal" : "font-medium"} ${isSetAside ? "text-sol-text-muted" : "text-sol-text"} ${isSlashCommand ? "font-mono" : ""}`}
          />
          <span className="flex min-w-0 items-center gap-1.5">
            {line.reason && <span data-mc-compact-reason className={`hidden max-w-[9rem] truncate text-meta ${meta.text}`}>{line.reason}</span>}
            {/* The Priorities view's rank, on the one line a compact card keeps (its third line, where the chip sits otherwise, is hidden there). */}
            {rankChip && <span data-mc-compact-rank className="hidden min-w-0">{rankChip}</span>}
            {ship && <Mark id="inbox.ship" labeled className="min-w-0 shrink overflow-hidden"><SessionShipChip ship={ship} /></Mark>}
            <BrowserPaneOfferGlyph offer={session.browser_pane_offer} />
            {isFavorite && (
              <button type="button" data-mc-fav aria-label="Unfavorite" onClick={(e) => { e.stopPropagation(); onToggleFavorite?.(session._id); }} className="flex items-center text-sol-yellow hover:opacity-70">
                <Mark id="inbox.favorite"><Star className="w-3 h-3" fill="currentColor" /></Mark>
              </button>
            )}
            {mine && <span data-mc-mine className="flex items-center text-sol-text-dim"><Mark id="inbox.mine"><Lock className="w-3 h-3" /></Mark></span>}
            {teamSession && (
              <span data-mc-team className="flex items-center gap-1 text-sol-violet">
                <Mark id="inbox.team"><Users className="w-3 h-3" /></Mark>
                {answeredBy && status !== "needs_you" && <span className="text-meta whitespace-nowrap">{answeredBy} answered</span>}
              </span>
            )}
            {session.is_pinned && <span data-mc-pin className="flex items-center text-sol-magenta"><Mark id="inbox.pinned"><ModernPinGlyph filled className="w-3 h-3" /></Mark></span>}
            <CoOwnerFaces owners={coOwners} />
            {time && <span data-mc-time title={details} className="shrink-0 whitespace-nowrap text-meta tabular-nums text-sol-text-dim">{time}</span>}
          </span>
        </div>
        <div data-mc-line2 className={`mt-0.5 flex min-w-0 items-start gap-2 ${hasThumb ? "pr-11" : ""}`}>
          <span className="flex h-[18px] w-5 shrink-0 items-center justify-center"><SessionStatusMark status={line.queuedPlace ? "dormant" : status} labeled={statusWordShown} /></span>
          <p title={lineTitle} className={`min-w-0 flex-1 ${nested ? "text-meta" : "text-ui"} ${expanded || status === "needs_you" ? "line-clamp-2" : "truncate"}`}>
            {statusWordShown && <SessionStatusWord status={status} word={withOwner} title={withOwner ? "" : meta.meaning} className="font-medium" />}
            {line.reason && <span className={meta.text}>{statusWordShown && <span aria-hidden className="text-sol-text-dim"> · </span>}{line.queuedPlace
              ? <Link href="/resources#queue" data-mc-queued={line.queuedPlace} onClick={(e) => e.stopPropagation()} className={`${SESSION_STATUS.dormant.text} underline decoration-sol-text-dim/50 underline-offset-2 hover:decoration-current`}>{line.reason}</Link>
              : line.reason}</span>}
            {line.text && (
              <span className="text-sol-text-muted">
                {(statusWordShown || line.reason) && <span aria-hidden className="text-sol-text-dim"> · </span>}
                {line.prompt && <span aria-hidden className="font-mono text-sol-text-dim">&gt; </span>}
                {line.text}
              </span>
            )}
          </p>
        </div>
        {/* Each chip draws nothing when it has nothing to say; an empty line
            takes no room (modernSessionCard.css, :empty). */}
        <div data-mc-line3 className={`mt-1.5 flex min-w-0 items-center gap-1 overflow-hidden pl-7 ${hasThumb ? "pr-11" : ""}`}>
          {chips}
        </div>
        <AssignedPingStrip session={session} now={now} onAckAssignment={onAckAssignment} />
      </div>
      {hasThumb && (
        <button
          type="button"
          data-mc-thumb
          onClick={(e) => { e.stopPropagation(); setThumbZoom(true); }}
          className="absolute right-3 top-8 h-9 w-9 overflow-hidden rounded-control border border-sol-border cursor-zoom-in"
          title="View image"
        >
          <img src={thumbSrc!} alt="" loading="lazy" draggable={false} onError={() => setThumbBroken(true)} className="h-full w-full object-cover" />
        </button>
      )}
      {thumbZoom && thumbSrc && <ImageLightbox src={thumbSrc} onClose={() => setThumbZoom(false)} />}
      {!isForeignSession && (
        isSetAside || onRestore ? (
          <ModernCardToolbar
            session={session}
            onRestore={onRestore && (() => onRestore(session._id))}
            restoreLabel="Restore"
            onKill={onKill && (() => onKill(session._id))}
            killLabel={isStashed || isClosedSession(session) ? "Kill" : "Remove from list"}
          />
        ) : (
          <ModernCardToolbar
            session={session}
            onPin={pinnable && onPin ? (e) => onPin(session._id, e) : undefined}
            onLabel={!nested && onOpenLabels ? () => onOpenLabels(session) : undefined}
            onFileDone={fileDone ? () => { void animatedSetSessionRest(session._id, "done"); } : undefined}
            onClose={onClose && (() => onClose(session._id))}
          />
        )
      )}
    </div>
  );
}
