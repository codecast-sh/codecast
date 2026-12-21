import { awaitingOkIds } from "../../lib/decisionQueue";
import React, { useCallback, useMemo, useRef, memo } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { toast } from "sonner";
import { withSafetyBlock, isHostedAgentType, isDimmed } from "@codecast/shared/contracts";
import { hostedStopOf } from "../../lib/hostedNotice";
import { imageBytes } from "../../lib/imageByteCache";
import { compressImage } from "../../lib/compressImage";
import { threadStateView } from "../../lib/threadState";
import { sessionIdleAt, sessionLiveAt } from "../../lib/liveness";
import { sessionPanePath, startPaneDrag } from "../../lib/stage";
import { identityPrefsOf, identityRowOf, identitySig, roleLookingAfter } from "../../lib/sessionIdentity";
import { useLiveIdentityRow } from "../../hooks/useLiveIdentityRow";
import { clickBucketChip, clickProjectChip } from "../../store/chipFilterClicks";
import { workProjectSig } from "../../lib/workProjectSig";
import { dormantActivityOf } from "../../lib/railActivity";
import { useInboxStore, useTrackedStore, convHasPendingSend, isUnsentConversation, resolveSessionAuthor, showsBlockedBadge, convBucketMap, getProjectName, railRowPlacement, sidebarStatusOf, type InboxSession, type SessionRoleSnapshot } from "../../store/inboxStore";
import { promptTitle } from "@codecast/shared/contracts/assistant";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { latestRestartRow, restartPending } from "../../lib/sessionCommands";
import { useAckAssignment } from "../../hooks/useAckAssignment";
import { memberListSig, rosterIdentity } from "../../hooks/useTeamRoster";
import { anchorIdentitySig, anchorIdentityFromSig } from "../../hooks/useSyncAnchors";
import { viewersOf, viewersSig } from "../presence/memberPresence";
import { rosterDeviceOf, deviceWakesOnUse } from "../DeviceBadge";
import { sessionProfileFor, sessionProfileIdOf } from "@codecast/shared/contracts/agentProfileSession";
import { localDeviceIdOf } from "../../hooks/useLocalDeviceId";
import { useTipActions, checkMilestone } from "../../tips";
import { formatIdleDuration, sessionCardTitle } from "../../lib/sessionCard";
import { pendingAsk } from "../../lib/conversationTitle";
import { hostedRowTitle } from "../../lib/hostedRowTitle";
import { SessionCardView, type SessionCardChrome, type SessionCardViewProps } from "./SessionCardView";
import { ModernSessionCardView } from "./ModernSessionCard";
import { ownerRoleHandleOf, ownerSessionTitleOf, withOwnerFactsOf, withOwnerLabelOf } from "../../lib/withOwner";
import { coOwnersOf, coOwnersSig } from "../../lib/coOwners";
import { holdOwnerCard, watchOwnerCard } from "../../lib/visibleOwnerCards";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { isConvexId } from "../../lib/entityLinks";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { useInboxSelection } from "../../lib/inboxSelection";
import { sessionShipSig, sessionShipFromSig } from "../../hooks/useSessionShipState";
import { sessionPullRequestsSig, titledSessionPullRequests } from "../../lib/sessionPullRequests";
import { resolveImageThumbs, resolveShowBranchPill, resolveShowCharacters } from "../../lib/uiPrefDefaults";
import { activeTeamIdOf, teamMembersOf } from "../../lib/activeTeam";
import { teamHasFeature } from "../../lib/teamFeatureRule";

// The inbox session card's container: the store, the clock, the mutations and
// every action a gesture reaches. It renders SessionCardView, which draws.

// The card's store reads as pure projections, so they can be BOTH a dep of the
// card's single subscription and the value it renders (ct-49746).

/** The card-chrome toggles the row draws, as one string. WeakMap-cached on
 *  `clientState.ui` so 100+ mounted SessionCards share one computation. */
const cardChromeSigCache = new WeakMap<object, string>();
const DEFAULT_CARD_CHROME_SIG = `${false ? 1 : 0}${true ? 1 : 0}${resolveImageThumbs(undefined) ? 1 : 0}${false ? 1 : 0}${resolveShowBranchPill(undefined) ? 1 : 0}${true ? 1 : 0}${resolveShowCharacters(undefined) ? 1 : 0}`;

function cardChromeSig(clientState: any): string {
  const ui = clientState?.ui;
  if (!ui || typeof ui !== "object") return DEFAULT_CARD_CHROME_SIG;
  let cached = cardChromeSigCache.get(ui);
  if (cached !== undefined) return cached;
  cached = `${ui.show_model_badge === true ? 1 : 0}${ui.show_agent_icon !== false ? 1 : 0}${resolveImageThumbs(ui) ? 1 : 0}${ui.personify_sessions === true ? 1 : 0}${resolveShowBranchPill(ui) ? 1 : 0}${ui.show_device_icon !== false ? 1 : 0}${resolveShowCharacters(ui) ? 1 : 0}`;
  cardChromeSigCache.set(ui, cached);
  return cached;
}

/** Visible-child parent link: the parent's title, so the card wakes on that
 *  string and never on the parent row's own churn. */
function spawnedByTitleOf(s: any, spawnedById: string | null): string | null {
  if (!spawnedById) return null;
  return (s.sessions[spawnedById]?.title || (s.conversations[spawnedById] as any)?.title) ?? null;
}

/** The conversation row's authorship fields only — the whole row's identity
 *  flips on every liveness tick. */
function convAuthorSig(conv: any): string | null {
  const c = conv as any;
  if (!c) return null;
  return `${c.user_id ?? ""}\u0000${c.is_own === undefined ? "" : c.is_own ? "1" : "0"}\u0000${c.acting_user_id ?? ""}\u0000${c.user?.name ?? ""}\u0000${c.user?.email ?? ""}\u0000${c.user?.avatar_url ?? ""}`;
}

// The role a standing session rides (S28): the snapshot on the parent's own
// standing row, found by the pointer the row carries. Read once per render
// from the store; the aria text is all it feeds.
function leadRoleOf(session: { org_role_id?: string | null; standing_role_id?: string | null }): SessionRoleSnapshot | null {
  if (!session.standing_role_id || !session.org_role_id) return null;
  const rows = useInboxStore.getState().sessions;
  for (const id in rows) {
    const r = rows[id];
    if (r.standing_role_id && String(r.standing_role_id) === String(session.org_role_id) && r.role) return r.role;
  }
  return null;
}

// The card's name off its own store row: the hosted name rule for hosted
// rows, the session's title otherwise.
function liveCardTitle(s: Parameters<typeof hostedRowTitle>[0], cardId: string, hosted: boolean, session: InboxSession): string {
  return hosted ? hostedRowTitle(s, cardId) : sessionCardTitle(s.sessions[cardId] ?? session, pendingAsk(s.pendingMessages[cardId]));
}

// The placement the Modern card reads where no section decides its word, as
// one string for the card's clock signature: a time term that re-files the
// row (a status aging past its trust, a snooze ending) re-renders it.
function modernPlacementSig(session: InboxSession, t: number): string {
  const p = railRowPlacement(session, t);
  return `${p.state}|${p.bucket}`;
}

// Store actions the card reaches, the same for every card.
const toggleFavorite = (id: string) => useInboxStore.getState().toggleFavorite(id);
const openLabels = (session: InboxSession) =>
  useInboxStore.getState().openPalette({ targets: [session], targetType: "session", mode: "bucket" });
const filterProject = (session: InboxSession, e: React.MouseEvent) =>
  clickProjectChip(getProjectName(session.git_root, session.project_path), session.git_root || session.project_path || null, e.altKey, e.shiftKey);
const filterLabel = (session: InboxSession, e: React.MouseEvent) => {
  const bucketId = convBucketMap(useInboxStore.getState().bucketAssignments)[session._id];
  if (bucketId) clickBucketChip(bucketId, e.altKey, e.shiftKey);
};
const openComments = (id: string) => {
  const st = useInboxStore.getState();
  st.requestNavigate(id, { source: "gesture" });
  st.setCommentRailOpen(true);
};
const toggleSelect = (id: string) => useInboxSelection.getState().toggle(id);
const paneDragStart = (sessionId: string) => (e: React.DragEvent, title: string) =>
  startPaneDrag(e, { path: sessionPanePath(sessionId), title });

export type SessionCardProps = Pick<
  SessionCardViewProps,
  | "session" | "isActive" | "isParentActive" | "isSelected" | "isUnread" | "isFavorite" | "sessionLabel" | "priorityRank"
  | "variant" | "sectionStatus" | "forkColorKey" | "subRow" | "underParent" | "roleSessions"
  | "onSelect" | "onClose" | "onDefer" | "onRestore" | "onKill" | "onNavigateToSession" | "onCardContextMenu" | "onPickCharacter"
> & {
  globalIndex: number;
  onPin?: (id: string) => void;
};

export { hostedRowTitle };

export const SessionCard = memo(function SessionCard({
  session: row,
  onPin,
  onNavigateToSession,
  globalIndex: _globalIndex,
  ...rest
}: SessionCardProps) {
  // Applied here as well as in the view: the clock signature below reads the
  // blocked chip, which a safety block turns on.
  const session = withSafetyBlock(row);
  // Modern draws ModernSessionCardView from the same props; Classic and
  // Minimal draw SessionCardView exactly as before.
  const modern = useIsModernStyle();
  const tipActions = useTipActions();
  const spawnedById = session.spawned_by_conversation_id || null;
  const anchorId = session.is_anchor ? (session.anchor_id ?? null) : null;
  const deviceId = session.owner_device_id;
  // The provider profile it runs under (Claude Code's or Codex's), if any: its look comes from the machine's roster row
  // (a blank session not yet placed names its machine in target_device_id), read below from
  // this card's one subscription and handed down, so no icon or label mounts one of its own.
  const profileId = sessionProfileIdOf(session);
  const profileDeviceId = profileId ? (deviceId ?? session.target_device_id ?? null) : null;
  const hasDraft = !!session._hasDraft;
  const cardId = session._id;
  const hosted = isHostedAgentType(session.agent_type);
  // ONE subscription for the whole card (ct-49746). Every value below used to be
  // its own useInboxStore/hook subscription — 13 of them, so a sidebar showing 75
  // rows held ~1000 subscriptions and zustand ran ~1000 selectors on every
  // publish. The deps are the same narrow projections as before, so the card
  // still wakes on exactly the fields it draws and on nothing else; only the
  // number of subscribers changed. Same pattern as SessionListPanel.
  // Where no section decides the word (a flat view, a row nested under its
  // card), a Dormant row reads the rail's split (lib/railActivity), so it says
  // Working or Shipping as its grouped card would. Its dep below returns a
  // string, so the card wakes only when the split moves.
  const splitHere = modern && (!!rest.underParent || (!rest.sectionStatus && (!rest.variant || rest.variant === "default")));
  const st = useTrackedStore([
    (s) => s.blockedReviveRequestedAt[cardId],
    (s) => convHasPendingSend(s.pendingMessages[cardId]),
    // This row's restart, from the one sessionCommands home (small: one row
    // per commanded session), Object.is-stable until the row itself changes.
    (s) => latestRestartRow(s.sessionCommands, cardId),
    // The three card-chrome toggles fold into one string: they change together
    // (a settings write) and never independently at heartbeat rate.
    (s) => cardChromeSig(s.clientState),
    (s) => spawnedByTitleOf(s, spawnedById),
    // The title of the session that owns it, when that session answers its wait.
    (s) => ownerSessionTitleOf(s, withOwnerFactsOf(s as never, session)),
    (s) => ownerRoleHandleOf(s as never, withOwnerFactsOf(s as never, session)),
    // Its other owners, from the owners read (sessionOwners), as one string.
    (s) => coOwnersSig(s as never, cardId),
    (s) => (hasDraft ? ((s.drafts[cardId]?.draft_message as string | undefined) ?? "") : ""),
    (s) => s.currentUser?._id?.toString?.() ?? null,
    (s) => convAuthorSig(s.conversations[cardId]),
    // The roster's own object, Object.is-stable between roster pushes.
    (s) => rosterDeviceOf(s.machineRoster as any, deviceId),
    // The profile's machine: a constant undefined for every card with no profile.
    (s) => rosterDeviceOf(s.machineRoster as any, profileDeviceId),
    (s) => localDeviceIdOf(s),
    (s) => memberListSig(teamMembersOf(s)),
    (s) => teamHasFeature(s.teams as any[], activeTeamIdOf(s), "team_sessions"),
    (s) => anchorIdentitySig((s as any).anchors, anchorId),
    // Teammates who have this session open (their faces in the meta row and
    // a ring on the card). The signature is the viewer id list, so a roster
    // push that changes nothing about who is here wakes nothing.
    (s) => viewersSig(teamMembersOf(s), cardId, s.currentUser?._id?.toString?.() ?? null),
    // A hosted conversation that ended on a stop notice: the kind, a string,
    // so a streamed message wakes the card only when the answer changes.
    (s) => (hosted ? hostedStopOf(s.sessions[cardId] ?? session, s.messages[cardId]) : null),
    (s) => (hosted ? awaitingOkIds(s.sessionDecisions).has(cardId) : false),
    // The card's name, read off its own row: the list wakes on structure only
    // (sessionStructuralSig leaves the title out), so a rename that arrives
    // through the feed reaches the card here. Hosted rows use the hosted name
    // rule (hostedRowTitle), so the rail and the header agree from the first
    // seconds on. A string, so only a changed name wakes the card.
    (s) => liveCardTitle(s, cardId, hosted, session),
    // Dim (shared isDimmed), read off its own row: the list's wake signature
    // leaves the stamp out, so a dim reaches the card here.
    (s) => isDimmed(s.sessions[cardId] ?? session),
    // Where its work is on its way to production, as the chip's words.
    (s) => sessionShipSig(s as any, cardId),
    // Every pull request the session links, as their states in one string.
    (s) => sessionPullRequestsSig(s as any, cardId),
    // The project it works in, as one short string.
    (s) => workProjectSig(s as any, cardId),
    // Modern only: a pending `cast decide` on this session, so the card in
    // Decisions says Needs you. Constant (false) in Classic and Minimal.
    (s) => (modern && !hosted ? awaitingOkIds(s.sessionDecisions).has(cardId) : false),
    // The rail's split for a Dormant row drawn outside a section (splitHere):
    // a wake signal only, read at publish time; the body reads it again at the
    // card's coarse clock.
    (s) => (splitHere ? dormantActivityOf(s, s.sessions[cardId] ?? session, railRowPlacement(session, Date.now()).bucket, Date.now()) : null),
  ]);
  const liveTitle = liveCardTitle(st, cardId, hosted, session);
  const prSig = sessionPullRequestsSig(st as any, cardId);
  // Titles off the rows at render: a rename alone need not wake the card.
  const linkedPrs = useMemo(() => titledSessionPullRequests(st as any, cardId), [prSig, cardId]); // eslint-disable-line react-hooks/exhaustive-deps
  const meId = st.currentUser?._id?.toString?.() ?? null;
  const viewers = viewersOf(teamMembersOf(st), cardId, meId);
  const stoppedKind = hosted ? hostedStopOf(st.sessions[cardId] ?? session, st.messages[cardId]) : null;
  // The amber blocked chip's revive stamp — read before the clock below so its
  // TTL participates in the clock's re-render signature.
  const reviveRequestedAt = st.blockedReviveRequestedAt[cardId];
  const reviveRequestedAtRef = useRef(reviveRequestedAt);
  reviveRequestedAtRef.current = reviveRequestedAt;
  const restartRow = latestRestartRow(st.sessionCommands, cardId);
  const restartRowRef = useRef(restartRow);
  restartRowRef.current = restartRow;
  // Threshold clock, not a raw tick: every card on screen shares the 30s
  // clock, so a plain useCoarseNow re-rendered the WHOLE list once per tick
  // forever. Project the clock onto what this card actually draws from time —
  // the idle-age label, liveness staleness, the blocked-badge TTL, and the
  // pinned-state age line — and re-render only when one of those flips.
  const coarseNow = useNowWhen(
    (t) =>
      `${formatIdleDuration(session.updated_at)}|${sessionIdleAt(session, t) ? 1 : 0}|` +
      `${showsBlockedBadge(session.pending_api_error, false, reviveRequestedAtRef.current, t) ? 1 : 0}|` +
      `${threadStateView(session, session.message_count, t)?.cardLine ?? ""}|` +
      `${restartPending(restartRowRef.current, t) ? 1 : 0}` +
      // Modern reads the row's placement where no section decides its word,
      // and so does the pin's status chip on a card drawn outside a section.
      (modern || !rest.sectionStatus ? `|${modernPlacementSig(session, t)}` : ""),
    30_000,
  );
  // The machine behind a worktree, read straight off the persisted roster —
  // useDevices() here would mount the roster feeder once per card. Only a cloud
  // host earns an icon: a worktree on your own laptop needs no explaining.
  const ownerDevice = rosterDeviceOf(st.machineRoster as any, deviceId);
  const runHost = ownerDevice && deviceWakesOnUse(ownerDevice) ? ownerDevice : null;
  const profileDevice = rosterDeviceOf(st.machineRoster as any, profileDeviceId);
  const profile = useMemo(
    () => sessionProfileFor(profileDevice as any, session),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profileDevice, profileId, session.agent_type, session.claude_profile_model, session.codex_profile_model, session.opencode_profile_model, session.model],
  );
  // Where the session runs, when that is worth a glance: any cloud machine,
  // or another of your machines when this window knows which one it is on.
  const localDeviceId = localDeviceIdOf(st);
  const placeDevice = ownerDevice && (ownerDevice.is_remote || (localDeviceId && ownerDevice.device_id !== localDeviceId)) ? ownerDevice : null;
  const chromeSig = cardChromeSig(st.clientState);
  const chrome = useMemo<SessionCardChrome>(() => ({
    showModelBadge: chromeSig[0] === "1",
    showAgentIcon: chromeSig[1] === "1",
    prefs: identityPrefsOf({ personify_sessions: chromeSig[3] === "1", show_characters: chromeSig[6] === "1" }),
    showBranchPill: chromeSig[4] === "1",
    showDeviceIcon: chromeSig[5] === "1",
  }), [chromeSig]);
  // Cache-first bytes: a thumbnail seen once paints locally (and offline)
  // instead of re-fetching per scroll-through of the inbox.
  const thumbSrc = imageBytes.useSrc(chromeSig[2] === "1" ? session.image_preview_url : undefined);
  // Distrust a frozen live status the same way the bucket does: a row that aged
  // out of the liveness overlay keeps its last is_idle:false forever, so without
  // this an agent that finished 15 days ago still pulses green while sitting in
  // needs-input. Past the trust TTL (keyed on updated_at, which a real working
  // agent bumps far more often) the pulse goes dark — the dot and the bucket now
  // read the SAME staleness check, so they can't disagree.
  const activity = splitHere ? dormantActivityOf(st, st.sessions[cardId] ?? session, railRowPlacement(session, coarseNow).bucket, coarseNow) : null;
  const isLive = sessionLiveAt(session, Date.now());
  // Clears when the daemon reports or the session is confirmed back; a command
  // nothing ever answers expires at its deadline (the coarse clock above).
  const restarting = restartPending(restartRow, coarseNow);
  // Author of THIS session — shown only when it isn't the current user's own. The
  // inbox cache is user-scoped, so a teammate's session is here only because it was
  // opened (deep-link / search / palette). The conversation meta (written on every
  // view: is_own + user) covers rows cached before injection carried author fields;
  // the roster keys display off user_id so a teammate rename/avatar shows instantly.
  // Only the viewer's id is read here (author resolution + foreign check), so
  // subscribe to that string, not the whole user doc — the doc's identity
  // churns on daemon heartbeat fields and would re-render every card.
  const currentUser = useMemo(() => (meId ? ({ _id: meId } as any) : null), [meId]);
  const teamMembers = rosterIdentity(teamMembersOf(st));
  // Under the owners model, its other owners as faces beside the time.
  const ownersSig = coOwnersSig(st as never, cardId);
  const coOwners = useMemo(() => coOwnersOf(st as never, cardId, meId, teamMembers), [ownersSig, meId, teamMembers]); // eslint-disable-line react-hooks/exhaustive-deps
  // Under the owners model its owners are read in the window's batched read
  // while the card is in the viewport.
  const ownersModel = session.owners_model === true && isConvexId(cardId);
  useWatchEffect(() => {
    if (!ownersModel) return undefined;
    const els = typeof document === "undefined" ? [] : [...document.querySelectorAll(`[data-session-id="${cardId}"]`)];
    const releases = els.length ? els.map((el) => watchOwnerCard(el, cardId)) : [holdOwnerCard(cardId)];
    return () => { for (const release of releases) release(); };
  }, [ownersModel, cardId, modern]);
  const ownerRow = withOwnerFactsOf(st as never, session);
  const convMetaSig = convAuthorSig(st.conversations[cardId]);
  const convMeta = useMemo(() => {
    if (convMetaSig === null) return null;
    const [user_id, is_own, acting_user_id, name, email, avatar_url] = convMetaSig.split("\u0000");
    return {
      user_id: user_id || undefined,
      is_own: is_own === "" ? undefined : is_own === "1",
      acting_user_id: acting_user_id || null,
      user: name || email || avatar_url ? { name: name || null, email: email || null, avatar_url: avatar_url || null } : null,
    };
  }, [convMetaSig]);
  // Who this row is (lib/sessionIdentity), with the role read from the role
  // rows. A thin row (a favorite, a visited teammate's session) carries no
  // role pointer, so the conversation's acting bot finds the role for it.
  const sessionIdentitySig = identitySig(session as any);
  const identityBase = useMemo(() => {
    const row = identityRowOf(session as any);
    return row.acting_user_id || !convMeta?.acting_user_id ? row : { ...row, acting_user_id: convMeta.acting_user_id };
  }, [sessionIdentitySig, convMeta?.acting_user_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const identity = useLiveIdentityRow(identityBase);
  // A role's own card names the role on its title line, so the meta row adds
  // no author chip repeating it.
  const author = useMemo(
    () => identity.standing_role_id && identity.role ? null : resolveSessionAuthor({ ...session, standing_role_id: identity.standing_role_id, role: identity.role }, convMeta, currentUser, teamMembers, identityPrefsOf({ show_characters: chromeSig[6] === "1" })),
    [session.user_id, session.author_name, session.author_avatar, session.acting_user_id, identity, convMeta, currentUser, teamMembers, chromeSig], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // An anchor's own row is marked as such — the glyph in place of the agent
  // icon, and the scope pill (Personal / team name) beside the title — so a
  // standing member never reads as just another session.
  const anchorSig = anchorIdentitySig((st as any).anchors, anchorId);
  const anchorIdentity = useMemo(() => anchorIdentityFromSig(anchorSig), [anchorSig]);
  // The role above a nested row (R1), read through lib/sessionIdentity.
  // The role this row rides: its own pointer's snapshot for a hand; for a
  // role's standing session under a role (org-staffing.md S28) the parent's
  // snapshot lives on the parent's standing row, so it is read from there.
  const roleAbove = rest.subRow === "role" ? roleLookingAfter(session) ?? leadRoleOf(session) : null;
  const generateUploadUrl = useMutation(api.images.generateUploadUrl);
  const ackAssignment = useAckAssignment();

  const handleDropFiles = useCallback(async (dropped: File[], title: string) => {
    const files = dropped.filter(f => f.type.startsWith("image/"));
    if (files.length === 0) {
      if (dropped.length > 0) toast.error("Only image files are supported");
      return;
    }
    try {
      const storageIds: Id<"_storage">[] = [];
      for (const file of files) {
        const uploaded = await compressImage(file);
        const uploadUrl = await generateUploadUrl({});
        const result = await fetch(uploadUrl, { method: "POST", headers: { "Content-Type": uploaded.type }, body: uploaded });
        const { storageId } = await result.json();
        storageIds.push(storageId);
      }
      useInboxStore.getState().sendMessage(cardId, "[image]", storageIds);
      toast.success(`Attached ${files.length} image${files.length > 1 ? "s" : ""} to "${title}"`);
    } catch {
      toast.error("Failed to attach files");
    }
  }, [cardId, generateUploadUrl]);

  const isPinned = !!session.is_pinned;
  const handlePin = useMemo(() => onPin && ((id: string, e: React.MouseEvent) => {
    onPin(id);
    tipActions.whisper("session.pin", e);
    if (!isPinned) checkMilestone("m-first-pin");
  }), [onPin, tipActions, isPinned]);
  const openParent = useCallback(
    (id: string) => (onNavigateToSession ?? useInboxStore.getState().navigateToSession)(id),
    [onNavigateToSession],
  );
  const handlePaneDragStart = useMemo(() => paneDragStart(cardId), [cardId]);
  const selecting = useInboxSelection((sel) => sel.ids.length > 0);

  // A hosted draft (nothing sent yet) is something the person started, not
  // news: it never takes the unread weight, and it is named from what they
  // typed, else "Untitled draft".
  const unsentDraft = hosted && !liveTitle && isUnsentConversation(session);
  const draftTitle = unsentDraft ? (promptTitle(st.drafts[cardId]?.draft_message as string | undefined) || "Untitled draft") : "";
  const CardView = modern ? ModernSessionCardView : SessionCardView;

  return (
    <CardView
      {...rest}
      {...(unsentDraft ? { isUnread: false } : {})}
      session={session}
      mine={teamHasFeature(st.teams as any[], activeTeamIdOf(st), "team_sessions") && session.is_private === true && !!session.team_id && !session.team_session}
      teamSession={!!session.team_session}
      answeredBy={session.team_session && session.team_answered_by && String(session.team_answered_by) !== String(st.currentUser?._id ?? "")
        ? (((teamMembersOf(st) as any[]) ?? []).find((m) => String(m?._id) === String(session.team_answered_by))?.name?.split(" ")[0] ?? null)
        : null}
      workProject={workProjectSig(st as any, cardId)}
      liveTitle={draftTitle || liveTitle || undefined}
      dimmed={isDimmed(st.sessions[cardId] ?? session)}
      roleAbove={roleAbove}
      placedStatus={rest.sectionStatus ? undefined : sidebarStatusOf(st, session, coarseNow)}
      activity={activity}
      now={coarseNow}
      chrome={chrome}
      liveness={{
        // A hosted conversation that stopped on a notice is settled: no live
        // dot, whatever the work state's heartbeat still says.
        // So is one waiting on an OK: it is the person's turn, not work.
        isLive: isLive && !(hosted && (stoppedKind || awaitingOkIds(st.sessionDecisions).has(cardId))),
        pendingSend: convHasPendingSend(st.pendingMessages[cardId]),
        blockedReviveAt: reviveRequestedAt,
        restarting,
        draft: hasDraft ? ((st.drafts[cardId]?.draft_message as string | undefined) ?? "") : "",
        stopped: stoppedKind,
        // An approval waits on the person: said on the row, since hosted
        // mode files it under Your turn with the replies.
        // The pending decision row is the one home for that (awaitingOkIds).
        asksOk: hosted && awaitingOkIds(st.sessionDecisions).has(cardId),
        ...(modern ? { asking: !hosted && awaitingOkIds(st.sessionDecisions).has(cardId) } : {}),
      }}
      viewerId={meId}
      author={author}
      identity={identity}
      viewers={viewers}
      ship={sessionShipFromSig(sessionShipSig(st as any, cardId))}
      linkedPrs={linkedPrs}
      spawnedByTitle={spawnedByTitleOf(st, spawnedById)}
      withOwner={withOwnerLabelOf(ownerRow, ownerSessionTitleOf(st, ownerRow), ownerRoleHandleOf(st as never, ownerRow))}
      coOwners={coOwners}
      anchorIdentity={anchorIdentity}
      runHost={runHost}
      placeDevice={placeDevice}
      profile={profile}
      thumbSrc={thumbSrc}
      selecting={selecting}
      onToggleSelect={toggleSelect}
      onPin={handlePin}
      onNavigateToSession={onNavigateToSession}
      onToggleFavorite={toggleFavorite}
      onOpenLabels={openLabels}
      onFilterProject={filterProject}
      onFilterLabel={filterLabel}
      onAckAssignment={ackAssignment}
      onOpenComments={openComments}
      onOpenParent={openParent}
      onPaneDragStart={handlePaneDragStart}
      onDropFiles={handleDropFiles}
    />
  );
});
