"use client";
// The scope page (docs/architecture/scopes-and-feed.md F4; org-roles-standing.md
// T6): one role, or the workspace root, as a conversation with the agent that
// owns the area, and the board (F3's tabs) as one panel beside it. The
// composer is Talk, and sending a line is the Wake: a line into the standing
// conversation is the same pending message `orgRoles.wake` enqueues. Paints
// from the orgTree store singleton (the same feeder the org page mounts) plus
// two per view queries: the board counts and the brief. Every edit is a store
// action that moves the page in the same tick and rides dispatch to orgRoles.*.
import { cleanChatOf } from "../../../lib/cleanThread";
import { useCallback, useMemo, useRef, useState } from "react";
import { threadStateCardLine } from "@codecast/shared/contracts";
import { useTourAutoStart } from "../../../tours/useTourAutoStart";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Archive, ArrowLeft, Check, MessageCircle, MessagesSquare, MoreHorizontal, Network, PanelRightClose, PanelRightOpen, Pause, Pin, PinOff, Play } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../ui/dropdown-menu";
import { useInboxStore, useTrackedStore, type PlanItem, type ProjectItem } from "../../../store/inboxStore";
import { useSyncOrgTree } from "../../../hooks/useSyncOrgTree";
import { useSyncProjects } from "../../../hooks/useSyncProjects";
import { useSyncTasks } from "../../../hooks/useSyncTasks";
import { useSyncPlans } from "../../../hooks/useSyncPlans";
import { useSyncDocs } from "../../../hooks/useSyncDocs";
import { useWorkspaceCollection } from "../../../hooks/useWorkspaceCollection";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { useRoleBrief, useScopeSummary, type ScopeRef } from "../../../hooks/useScopeQueries";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { useTitlebarHead } from "../../../hooks/useTitlebarHead";
import { cn } from "../../../lib/utils";
import { ShortcutTooltip } from "../../KeyboardShortcutsHelp";
import { canEditRole, queryProblem, roleStanding, scopeQueryRef, scopeSeatOf, stateLineBesideName } from "../../../lib/scopePage";
import { AnchorOnboarding } from "../../anchor/AnchorConversation";
import { InboxConversation, type SeatSession } from "../../../app/inbox/QueuePageClient";
import { useSeat } from "./useSeat";
import { ConversationHeaderTitle } from "../../conversation/ConversationHeaderBar";
import { SeatLead } from "./SeatLead";
import { RoleOffer } from "./RoleOffer";
import { useDiffViewerStore } from "../../../store/diffViewerStore";
import { useOverviewRailStore } from "../../../store/overviewRailStore";
import { RoleFace } from "../RoleFace";
import { RolePausedNote } from "../RolePausedNote";
import { RoleFailoverLine } from "../RoleFailoverNote";
import { parentName, roleManagerNames } from "../orgMeta";
import type { OrgRole, OrgTree } from "../orgTypes";
import { useScopeIds } from "../../../hooks/useScopeIds";
import { RolePanel } from "../../conversation/SessionOverview";
import { ScopePanel } from "./ScopePanel";
import { ObjectLink } from "../company/SheetFrame";
import { managersNamed } from "../company/sheets/sheetModel";
import { useRoleHead } from "../lines/useHeads";
import { useTeamRosterIdentity } from "../../../hooks/useTeamRoster";
import { scopeDefaultTab, scopeTabFromParam, scopeWorkViewFromParam, type ScopeTabKey } from "../../../lib/scopeTabs";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../ui/dialog";
import { RetireRoleConfirm } from "../RetireRoleConfirm";
import { isHeadOfPeopleRole, roleWords } from "../orgStaffingTypes";
import { isHeaderPinned, toggleHeaderPin } from "../../../lib/headerPins";
import { ConversationWithPanel } from "./ConversationWithPanel";
import { usePanelLayout } from "../../../hooks/usePanelLayout";
import { briefFirstLine } from "./scopeTypes";
import { retireToastText } from "../../../lib/retireRole";
import { useIdentityPrefs } from "../../../hooks/useIdentityPrefs";


const todayUtc = () => new Date().toISOString().slice(0, 10);

/** `session` is set when the inbox pane renders this page in place of a
 *  standing session (initiatives-projects-role-page.md I3): the pane's own
 *  props ride through to the conversation, the address stays the session's,
 *  and the board's tab is this visit's state rather than the URL's. */
export function ScopePageInner({ id, session, href }: { id: string; session?: SeatSession; /** The page's own address when it is not /org/<id>: /anchor renders the root role here (S22), and its tab must not move the person off it. */ href?: string }) {
  const base = href ?? `/org/${id}`;
  const { tree, ready } = useSyncOrgTree();
  const { characters } = useIdentityPrefs();
  // The panel's tabs paint from the store: keep the workspace's collections
  // fed here the way the project page does.
  useSyncProjects(); useSyncTasks(); useSyncPlans(); useSyncDocs();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { layout: panelLayout, phone, measureRef } = usePanelLayout();
  // In zen the header is the window's top row: it clears the traffic lights
  // and the zen corner, and drags the window (hooks/useTitlebarHead).
  const titlebarRef = useTitlebarHead<HTMLElement>();
  const now = useCoarseNow(30_000);
  const s = useTrackedStore([(st) => st.currentUser?._id]);
  const meId = s.currentUser?._id ? String(s.currentUser._id) : null;

  const isRoot = id === "workspace";
  const { role, anchor } = useMemo(() => scopeSeatOf(tree, id), [tree, id]);
  // A role's page introduces itself the first time one is opened (tours/).
  useTourAutoStart("org-role", !!role && !!tree && !phone);

  const projects = useWorkspaceCollection<ProjectItem>("projects");
  const plans = useWorkspaceCollection<PlanItem>("plans");
  const scopeIds = useScopeIds(role ? role.scope : null, plans);
  // An empty scope is the whole workspace (F1), for the root and for a role
  // alike: the server resolves a role's empty scope to nothing, so the page
  // names every project for it.
  const scopeRef: ScopeRef | null = useMemo(() => {
    if (!tree) return null;
    return scopeQueryRef(role, projects.map((p) => p._id), tree.workspace.kind === "team" ? tree.workspace.id : undefined);
  }, [role, tree, projects]);
  const { data: summary, error: summaryError, missing: summaryMissing } = useScopeSummary(scopeRef ?? "skip");
  const { data: brief, error: briefError, missing: briefMissing } = useRoleBrief(role?._id ?? null);
  // A read this server does not answer yet is nothing a person can act on: it shows as empty.
  const summaryProblem = summaryMissing ? null : queryProblem(summaryError, false, "The counts");
  const briefProblem = briefMissing ? null : queryProblem(briefError, false, "The role's notes");

  // -------- the panel's tab in the URL, like the project page
  const [paneTab, setPaneTab] = useState<ScopeTabKey | null>(null);
  const inPane = !!session;
  const tabParam = inPane ? paneTab : searchParams.get("tab");
  const tab: ScopeTabKey = scopeTabFromParam(tabParam, !!role);
  const setTab = useCallback((next: ScopeTabKey) => {
    if (inPane) { setPaneTab(next === scopeDefaultTab(!!role) ? null : next); return; }
    const params = new URLSearchParams(searchParams.toString());
    // The tab a scope opens on is its bare URL: a role's Overview, the root's activity.
    if (next === scopeDefaultTab(!!role)) params.delete("tab"); else params.set("tab", next);
    const qs = params.toString();
    router.replace(qs ? `${base}?${qs}` : base);
  }, [searchParams, router, base, role, inPane]);
  // The panel: the page opens on the conversation, with the panel collapsed to
  // its glance under the header; it opens beside the conversation, over it on a
  // narrow page, or as a sheet on the phone. A link straight to a tab opens the
  // panel on it, whatever the width.
  const [panelOpen, setPanelOpen] = useState<boolean>(() => !!tabParam);
  const openPanelOn = useCallback((next: ScopeTabKey) => { setTab(next); setPanelOpen(true); }, [setTab]);
  useWatchEffect(() => { if (tabParam) setPanelOpen(true); }, [tabParam]);
  // A page too narrow for the panel's column (a split pane) opens on the
  // conversation; the board would otherwise cover it as an overlay.
  useWatchEffect(() => { if (panelLayout === "overlay" && !tabParam) setPanelOpen(false); }, [panelLayout]);

  // -------- permissions: admins and the host reshape; the parent also edits the brief
  const me = tree?.people.find((p) => p.is_me) ?? (meId ? tree?.people.find((p) => p.user_id === meId) : undefined);
  const canEdit = canEditRole(tree, role, meId);
  const isParent = !!role && role.reports_to.kind === "user" && role.reports_to.user_id === (me?.user_id ?? meId);
  const canEditBrief = canEdit || isParent;

  // -------- actions
  const store = useInboxStore.getState;
  const update = useCallback((fields: Parameters<ReturnType<typeof store>["updateOrgRole"]>[1], opts?: { leave_sessions?: boolean }) => { if (role) store().updateOrgRole(role._id, fields, opts); }, [role, store]);
  // Pause and retire live in the header's menu and nowhere else; retire asks
  // first, in one dialog.
  const [retireOpen, setRetireOpen] = useState(false);
  // S16: the Head of People's confirm says what becomes of its standing agent; keeping
  // it restores its old title, so the person is never left without the
  // assistant they had.
  const retire = useCallback((standingSession?: "keep" | "retire") => {
    if (!role) return;
    store().retireOrgRole(role._id, standingSession);
    toast.success(retireToastText(role.name, standingSession));
    router.push("/org");
  }, [role, store, router]);
  // A seat never provisioned: the one gesture is to bring its agent online.
  // The tree re-syncs with the standing session when the server is done.
  const provisionRole = useInboxStore((s) => s.provisionOrgRole);
  const [provisioning, setProvisioning] = useState(false);
  const provision = useCallback(async () => {
    if (!role) return;
    setProvisioning(true);
    try {
      await provisionRole(role._id);
      toast.success(`${role.name} is starting`);
    } catch (e: any) {
      toast.error(e?.message?.replace(/^\[Request ID: [^\]]+\] Server Error\s*/i, "").split("\n")[0] ?? "Could not start the role");
      setProvisioning(false);
    }
  }, [role, provisionRole]);

  // -------- the standing agent
  // The pointer is on the role (org.tree stamps `standing` from the
  // conversation carrying standing_role_id); the anchors row stands in for a
  // tree that predates it, and is the root's only source.
  // In the pane the session on screen is the one the person opened.
  const standingId = session?.sessionId ?? (role ? (role.standing?.conversation_id ?? anchor?.conversation_id) : anchor?.conversation_id);
  const standingState = role ? (role.standing?.state ?? anchor?.state) : anchor?.state;

  // -------- header facts
  // The standing session heartbeats about once a second; subscribe to the two
  // fields the header branches on, never the row, so a heartbeat cannot
  // re-render the page. updated_at is read raw: the "active N ago" clock is
  // coarse (useCoarseNow) and a 30s stale read changes nothing it shows.
  const st = useTrackedStore([
    (x) => (standingId ? (x.sessions[standingId] as any)?.model : undefined),
    (x) => (standingId ? (x.sessions[standingId] as any)?.thread_state : undefined),
    // What the session pane's banners read; the inbox hands them in itself.
    (x) => (standingId && !inPane ? (x.sessions[standingId] as any)?.is_idle : undefined),
    (x) => (standingId && !inPane ? (x.sessions[standingId] as any)?.session_error : undefined),
    (x) => (standingId && !inPane ? (x.sessions[standingId] as any)?.last_user_message : undefined),
  ]);
  const standing = standingId ? st.sessions[standingId] : undefined;
  const model = (standing as any)?.model ?? null;
  const hostName = role ? tree?.people.find((p) => p.user_id === role.host_user_id)?.name ?? "the host" : tree?.workspace.name ?? "";
  const stateMeta = roleStanding(standingState);
  const counters = role?.counters && role.counters.day === todayUtc() ? role.counters : null;
  const boardLine = briefFirstLine(brief?.narrative);
  const standingStateLine = (standing as any)?.thread_state ? threadStateCardLine(String((standing as any).thread_state)) || null : null;
  // The tree's own pinned line stands in when the store has no row for the
  // seat yet (the same line the org card paints).
  const treeStateLine = (role ? role.standing?.state_line : anchor?.state_line)?.trim() || null;
  // The seat's own pinned line first (it is what the org card paints and
  // moves with the session), then the brief's first line, which a seat that
  // never wrote a brief still carries from the provisioning template.
  const stripeLine = standingStateLine || treeStateLine || boardLine;
  const headLine = stripeLine ? stateLineBesideName(stripeLine, role?.name ?? "") : null;
  // The root's opening line; a role's head says what it looks after, in the strip under its name.
  const rootSeat = !!anchor;
  const lead = useMemo(() => (tree && !role && rootSeat ? (
    <SeatLead data-scope-lead>
      I look after the whole workspace. Ask me for anything here: I answer, or start a session for the work and tell you which.
    </SeatLead>
  ) : null), [tree, role, rootSeat]);

  // -------- the conversation is the session page (I3)
  // The same pane the inbox mounts, so its banners, share control, context
  // panels and header actions are here by construction. The right side holds
  // one thing: the diff stays hidden while the board is open, and opening the
  // diff from the header closes the board.
  const diffOpen = useDiffViewerStore((x) => x.diffPanelOpen);
  const diffWasOpen = useRef(diffOpen);
  useWatchEffect(() => {
    if (diffOpen && !diffWasOpen.current) setPanelOpen(false);
    diffWasOpen.current = diffOpen;
  }, [diffOpen]);
  // Asking for the session overview puts the board away too, as it does the
  // diff. Opening the board ends that ask, so the next press is a new one.
  const overviewAsked = useOverviewRailStore((s) => !!standingId && s.peek === standingId);
  const overviewWasAsked = useRef(overviewAsked);
  useWatchEffect(() => {
    if (overviewAsked && !overviewWasAsked.current) setPanelOpen(false);
    overviewWasAsked.current = overviewAsked;
  }, [overviewAsked]);
  useWatchEffect(() => { if (panelOpen && overviewAsked) useOverviewRailStore.getState().setPeek(null); }, [panelOpen]);
  const { onSessionView, ...paneProps } = session ?? ({} as Partial<SeatSession>);
  const speaker = role ? role.name : anchor?.name ?? "the workspace agent";
  // The composer is Talk (F4.1): the host, the person the role reports to
  // and an admin send; anyone else reads and asks to send.
  // What the seat offers next sits above its composer; only the Head of
  // People's thread has one (RoleOffer renders nothing anywhere else).
  const offer = useMemo(() => (standingId ? <RoleOffer conversationId={standingId} /> : null), [standingId]);
  const seatBase = useSeat({ conversationId: standingId, speaker, ask: role && isHeadOfPeopleRole(role) ? "about the org" : undefined, lead, offer, canTalk: canEditBrief, hideDiff: panelOpen, onSessionView });
  const pinned = useInboxStore((st) => role ? isHeaderPinned(st, "role", role._id) : false);
  const seatAnchorId = useInboxStore((st) => (standingId ? (Object.values((st as any).anchors ?? {}) as any[]).find((a) => a?.conversation_id === standingId)?._id ?? null : null));
  const cleanChatOn = useInboxStore((st) => cleanChatOf((st as any).anchors, standingId ?? undefined));
  const setAnchorCleanChat = useInboxStore((st) => st.setAnchorCleanChat);
  const cleanChat = useMemo(() => (seatAnchorId && canEditBrief ? { on: cleanChatOn, onToggle: () => setAnchorCleanChat(seatAnchorId, !cleanChatOn) } : null), [seatAnchorId, canEditBrief, cleanChatOn, setAnchorCleanChat]);
  const closeForOverview = useCallback(() => setPanelOpen(false), []);
  const togglePanel = useCallback(() => setPanelOpen((v) => !v), []);
  const openRetire = useCallback(() => setRetireOpen(true), []);
  const paused = role?.status === "paused";
  const togglePause = useCallback(() => update({ status: paused ? "active" : "paused" }), [update, paused]);
  const words = useMemo(() => (role && tree ? roleWords(role, tree.workspace.kind === "team" ? tree.workspace.name : null, characters) : null), [role, tree, characters]);
  const name = words ? words.name : anchor?.name || tree?.workspace.name || "Workspace";
  const handle = role ? role.handle : "workspace";

  // -------- a seated role's header is its session's header (I3)
  // The same bar the session page draws, with the role's face and name where
  // the session's title goes and the role's controls (its menu, the panel
  // beside the conversation) at the end. The stripe above it and its tint
  // (data-seat, globals.css) carry the role's state.
  // On the role's own address the way back is the Org screen; in the inbox
  // pane the session header's own back (onBack) serves, as on any session.
  const ownAddress = !session?.onBack;
  const subtitle = words && words.subtitle !== words.name ? words.subtitle : null;
  const seatTitle = useMemo(() => (
    <ConversationHeaderTitle
      lead={<>
        {ownAddress && (
          <Link href="/org" className={cn(HEAD_ICON, "-ml-1")} style={{ color: "var(--sol-text-muted)" }} aria-label="Back to the org" data-scope-back="org">
            <ArrowLeft className="w-4 h-4" />
          </Link>
        )}
        {role ? <RoleFace role={role} size={20} className="shrink-0" /> : <Network className="w-4 h-4 shrink-0" style={{ color: "var(--sol-text-dim)" }} />}
      </>}
      text={<>
        <span style={{ fontFamily: "var(--font-serif)" }} data-scope-name>{name}</span>
        {subtitle && <span className="ml-2 font-normal text-meta" style={{ color: "var(--sol-text-dim)" }} data-scope-title>{subtitle}</span>}
      </>}
      tooltip={`@${handle}`}
    />
  ), [ownAddress, role, name, subtitle, handle]);
  const seatEnd = useMemo(() => (<>
    {paused && <PausedChip />}
    {role && tree && <RoleReportsTo role={role} tree={tree} />}
    <RoleMenu role={role} pinned={pinned} cleanChat={cleanChat} canEdit={canEdit} paused={paused} onSessionView={standingId ? seatBase.onSessionView : undefined} onPause={togglePause} onRetire={openRetire} />
    <PanelToggle open={panelOpen} root={!role} onClick={togglePanel} />
  </>), [paused, role, tree, pinned, cleanChat, canEdit, standingId, seatBase.onSessionView, togglePause, openRetire, panelOpen, togglePanel]);
  const seatHead = useMemo(() => ({ title: seatTitle, end: seatEnd }), [seatTitle, seatEnd]);
  const seat = useMemo(() => ({ ...seatBase, head: seatHead }), [seatBase, seatHead]);

  // -------- not found / loading
  if (!tree) {
    return (
      <div className="h-full flex items-center justify-center" style={{ background: "var(--sol-bg)", color: "var(--sol-text-dim)" }}>
        <div className="text-[12.5px]">{ready ? "This workspace has no org yet." : "Loading the org…"}</div>
      </div>
    );
  }
  if (!isRoot && !role) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 px-6 text-center" style={{ background: "var(--sol-bg)" }}>
        <Network className="w-8 h-8" style={{ color: "var(--sol-text-dim)" }} />
        <p className="text-[14px]" style={{ color: "var(--sol-text)" }}>That role is not in this workspace.</p>
        <p className="text-[12px]" style={{ color: "var(--sol-text-muted)" }}>It may be retired, or belong to another team. Switch the workspace or go back to the org.</p>
        <Link href="/org" className="mt-1 inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[12.5px] font-medium" style={{ background: "var(--sol-violet)", color: "var(--sol-bg)" }}><ArrowLeft className="w-3.5 h-3.5" /> Org</Link>
      </div>
    );
  }

  const noStanding = !standingId;
  const backHref = `${base}?tab=${tab}`;
  const panelNode = (
    <ScopePanel
      tree={tree}
      role={role}
      tab={tab}
      onTab={setTab}
      initialWorkView={scopeWorkViewFromParam(tabParam)}
      onClose={() => setPanelOpen(false)}
      layout={panelLayout}
      scopeRef={scopeRef}
      scopeIds={scopeIds}
      summary={summary}
      summaryProblem={summaryProblem}
      brief={brief}
      briefProblem={briefProblem}
      canEdit={canEdit}
      canEditBrief={canEditBrief}
      hostName={hostName}
      model={model}
      standingId={standingId ?? null}
      counters={counters}
      now={now}
      backHref={backHref}
      onUpdate={update}
    />
  );

  return (
    <div ref={measureRef} className="h-full flex flex-col overflow-hidden" data-scope-page={id} data-scope-layout={panelLayout} data-scope-panel-open={panelOpen ? "1" : "0"} style={{ background: "var(--sol-bg)", color: "var(--sol-text)", ["--seat-tint" as string]: stateMeta?.color ?? "var(--sol-violet)" }}>
      <style>{`
        @keyframes scope-rise { from { opacity: 0; transform: translateY(6px); } }
        .scope-feed-row { animation: scope-rise .28s cubic-bezier(.2,.7,.2,1) backwards; }
        @media (prefers-reduced-motion: reduce) { .scope-feed-row, .org-panel-in, .org-sheet-in { animation: none; } }
      `}</style>

      {/* state stripe: the standing session's work state, as a hairline the whole width */}
      <div className="shrink-0 h-[3px] w-full" style={{ background: stateMeta ? `linear-gradient(90deg, ${stateMeta.color}, color-mix(in srgb, ${stateMeta.color} 30%, transparent) 70%, transparent)` : "color-mix(in srgb, var(--sol-violet) 55%, transparent)" }} aria-hidden />

      {/* header, for a role with no conversation yet and the bare root: one
          row with the face, the name, its state line and who it reports to.
          A seated role's header is its session's header (seatHead above). */}
      {!standingId && <header ref={titlebarRef} data-scope-head className={cn("object-head-row scope-head-cq shrink-0 border-b", phone ? "px-2.5" : "px-4")} style={{ borderColor: "color-mix(in srgb, var(--sol-border) 22%, transparent)", background: stateMeta ? `linear-gradient(180deg, color-mix(in srgb, ${stateMeta.color} 5%, var(--sol-bg)) 0%, var(--sol-bg) 100%)` : undefined }}>
        <div className="flex items-center gap-2 min-w-0">
          {session?.onBack ? (
            <button type="button" onClick={session.onBack} className={HEAD_ICON} style={{ color: "var(--sol-text-muted)" }} aria-label="Back to the inbox" data-scope-back="inbox">
              <ArrowLeft className="w-4 h-4" />
            </button>
          ) : (
            <Link href="/org" className={HEAD_ICON} style={{ color: "var(--sol-text-muted)" }} aria-label="Back to the org" data-scope-back="org">
              <ArrowLeft className="w-4 h-4" />
            </Link>
          )}
          {/* The role's face (S13); the root workspace has none. */}
          {role && <RoleFace role={role} size={phone ? 24 : 26} className="shrink-0" />}
          <h1 className={cn("shrink-0 max-w-[40%] font-semibold tracking-tight leading-none truncate", phone ? "text-[15px]" : "text-[17px]")} style={{ fontFamily: "var(--font-serif)" }} title={`@${handle}`}>{name}</h1>
          {words && words.subtitle !== words.name && <span className="scope-head-wide min-w-0 shrink-[2] truncate whitespace-nowrap text-meta" style={{ color: "var(--sol-text-dim)" }} data-scope-title>{words.subtitle}</span>}
          {!role && <span className="shrink-0 inline-flex items-center gap-1 text-meta" style={{ color: "var(--sol-text-dim)" }}><Network className="w-3 h-3" /> whole workspace</span>}
          {paused && <PausedChip />}
          {/* The state line: the role's pinned line, else the first line of its notes. */}
          {headLine ? (
            <p className={cn("min-w-0 flex-1 truncate", phone ? "text-[12px]" : "text-[12.5px]")} style={{ color: "var(--sol-text-muted)" }} title={stripeLine ?? undefined} data-scope-stripe>{headLine}</p>
          ) : (
            <p className={cn("min-w-0 flex-1 truncate italic", phone ? "text-[12px]" : "text-[12.5px]")} style={{ color: "var(--sol-text-dim)" }} data-scope-stripe>{role ? "Not started yet." : "Everything in the workspace."}</p>
          )}
          {role && <RoleHeadFacts role={role} tree={tree} onOpen={panelOpen ? undefined : () => openPanelOn(scopeDefaultTab(true))} />}
          <RoleMenu role={role} pinned={pinned} cleanChat={cleanChat} canEdit={canEdit} paused={paused} onPause={togglePause} onRetire={openRetire} />
          <PanelToggle open={panelOpen} root={!role} onClick={togglePanel} />
        </div>
      </header>}

      {role && (
        <Dialog open={retireOpen} onOpenChange={setRetireOpen}>
          <DialogContent className="max-w-[440px] grid-cols-1" style={{ background: "var(--sol-card)", borderColor: "color-mix(in srgb, var(--sol-red) 35%, transparent)" }} data-retire-dialog>
            <DialogHeader>
              <DialogTitle className="text-[17px]" style={{ fontFamily: "var(--font-serif)" }}>Retire {role.name}?</DialogTitle>
              <DialogDescription className="text-[12.5px] leading-relaxed" style={{ color: "var(--sol-text-muted)" }}>
                {retireSentence(role, parentName(tree, role.reports_to))}
              </DialogDescription>
            </DialogHeader>
            <RetireRoleConfirm role={role} onRetire={(choice) => { setRetireOpen(false); retire(choice); }} onCancel={() => setRetireOpen(false)} />
          </DialogContent>
        </Dialog>
      )}

      {/* body: the conversation, the panel beside it */}
      <ConversationWithPanel open={panelOpen} layout={panelLayout} panel={panelNode} conversation={
        <div className="flex-1 min-w-0 min-h-0 flex flex-col" data-scope-conversation={standingId ?? "none"}>
          {paused && role && <RolePausedNote name={role.name} className={cn("mx-3 mt-2")} onResume={canEdit ? () => update({ status: "active" }) : undefined} />}
          {role?.failover && <RoleFailoverLine role={role} failover={role.failover} viewerId={me?.user_id ?? meId} nameOf={(id) => tree?.people.find((p) => p.user_id === id)?.name || "a teammate"} className={cn("mx-3 mt-2")} {...(canEdit || role.failover.from.user_id === (me?.user_id ?? meId) ? { onMoveBack: () => store().moveOrgRoleBack(role._id), onKeep: () => store().keepOrgRoleHere(role._id) } : {})} />}
          {standingId ? (
            <div className="flex-1 min-h-0">
              <RolePanel.Provider value={panelOpen ? closeForOverview : null}>
                <InboxConversation
                  isIdle={!!(standing as any)?.is_idle}
                  sessionError={(standing as any)?.session_error}
                  lastUserMessage={(standing as any)?.last_user_message}
                  {...paneProps}
                  sessionId={standingId}
                  seat={seat}
                  autoFocusInput={!phone}
                />
              </RolePanel.Provider>
            </div>
          ) : role ? (
            <ScopeUnseated role={role} tree={tree} canEdit={canEdit} hostName={hostName} busy={provisioning} onProvision={provision} onOpenBoard={() => setPanelOpen(true)} />
          ) : (
            <AnchorOnboarding compact />
          )}
        </div>
      } />
    </div>
  );
}

/** What a role looks after, in words (org-staffing.md S26): its projects and
 *  plans; the whole workspace for the Head of People while it names none; and
 *  for any other role with none, no area of its own. */
function areaOf(role: OrgRole | null): { names: string[]; whole: boolean } {
  const names = role ? [...role.scope_names.projects.map((p) => p.title), ...role.scope_names.plans.map((p) => p.title)] : [];
  return { names, whole: names.length === 0 && (!role || isHeadOfPeopleRole(role)) };
}

/** What retiring does, said once, where the person confirms it. */
function retireSentence(role: OrgRole, parent: string): string {
  const sessions = role.total === 0 ? "" : `Its ${role.total === 1 ? "session goes" : `${role.total} sessions go`} to the role that covers ${role.total === 1 ? "its" : "their"} area, or back to ${role.total === 1 ? "its owner" : "their owners"}. `;
  return `${sessions}Roles under it report to ${parent}. Its triggers are cancelled and its thread is kept.`;
}

/** The role's facts on its header row (cohesive build spec §5.4): the facts
 *  its sheet, its line and its hover card say, in the same order (whom it
 *  reports to, its state, what it carries, since when), and the goals it
 *  serves, kept to one line that gives way to the state line before it. Whom
 *  it reports to opens their sheet; while the panel is shut the facts open it
 *  on the overview. On a phone it stays on the header row too, where the
 *  narrow container keeps the state and drops the rest (.scope-head-cq), so
 *  a role spends one row of chrome as a session does (ct-87448). */
function RoleHeadFacts({ role, tree, onOpen }: { role: OrgRole; tree: OrgTree; onOpen?: () => void }) {
  const head = useRoleHead(role);
  const members = useTeamRosterIdentity() as Parameters<typeof managersNamed>[1];
  const reportsTo = managersNamed(tree, members, role);
  const keep = (e: React.MouseEvent) => e.stopPropagation();
  // The state first: it is the one fact that must survive a narrow pane.
  // Whom it reports to and what it carries truncate; since when goes first,
  // then whom it reports to (globals.css, .scope-head-cq).
  const cells = [
    { key: "state", fit: "shrink-0", node: head.facts.state },
    { key: "to", fit: (reportsTo.length > 1 ? "min-w-[8rem]" : "min-w-[5rem]") + " scope-head-wide", node: reportsTo.length ? <span className="inline-flex min-w-0 items-center gap-1" onClick={keep} data-scope-reports-to><span aria-hidden style={{ color: "var(--sol-text-dim)" }}>↳</span><ObjectLink n={reportsTo[0]} />{reportsTo.length > 1 && <span className="shrink-0 text-meta tabular-nums" style={{ color: "var(--sol-text-muted)" }} title={`Reports to ${reportsTo.map((n) => n.title).join(", ")}`} data-scope-more-managers>+{reportsTo.length - 1}</span>}</span> : null },
    // With nothing led or owned, what it carries is its charter: the brief says that whole.
    { key: "measure", fit: "min-w-0 max-w-[260px]", node: head.leads.length + head.goals.length > 0 ? head.lineFacts.measure : null },
    { key: "date", fit: "shrink-0 scope-head-mid", node: head.facts.date },
  ].filter((c) => c.node != null && c.node !== false);
  return (
    <div
      className={cn("min-w-0 shrink flex items-center gap-x-2 whitespace-nowrap overflow-hidden text-meta rounded-md px-1.5 h-6", onOpen && "cursor-pointer transition-colors hover:bg-sol-bg-highlight/40")}
      style={{ color: "var(--sol-text-muted)" }}
      onClick={onOpen}
      title={onOpen ? "Open the overview" : undefined}
      data-scope-head-facts
    >
      {cells.map((c, i) => (
        <span key={c.key} className={cn("inline-flex items-center gap-2", c.fit)}>
          {i > 0 && <span aria-hidden className="h-[3px] w-[3px] rounded-full shrink-0" style={{ background: "var(--sol-text-dim)" }} />}
          <span className="inline-flex min-w-0 items-center truncate">{c.node}</span>
        </span>
      ))}
      {head.serves.length > 0 && (
        <span className="inline-flex min-w-0 items-baseline gap-1.5" onClick={keep} data-scope-serves>
          <span aria-hidden className="h-[3px] w-[3px] rounded-full shrink-0 self-center" style={{ background: "var(--sol-text-dim)" }} />
          <span style={{ color: "var(--sol-text-dim)" }}>Serves</span>
          {head.serves.map((n) => <ObjectLink key={n.ref} n={n} className="max-w-[180px]" />)}
        </span>
      )}
    </div>
  );
}

function PausedChip() {
  return <span className="shrink-0 whitespace-nowrap text-meta px-1.5 h-[18px] inline-flex items-center rounded-md" style={{ background: "color-mix(in srgb, var(--sol-yellow) 14%, transparent)", color: "var(--sol-yellow)" }} data-scope-paused>paused</span>;
}

/** Whom a seated role reports to, on its session header: the one fact the
 *  session's own row does not already say. */
function RoleReportsTo({ role, tree }: { role: OrgRole; tree: OrgTree }) {
  const members = useTeamRosterIdentity() as Parameters<typeof managersNamed>[1];
  const reportsTo = managersNamed(tree, members, role);
  if (!reportsTo.length) return null;
  return (
    <span className="hidden md:inline-flex min-w-0 max-w-[180px] items-center gap-1 px-1 text-meta whitespace-nowrap" style={{ color: "var(--sol-text-muted)" }} title={`Reports to ${reportsTo.map((n) => n.title).join(", ")}`} data-scope-reports-to>
      <span aria-hidden style={{ color: "var(--sol-text-dim)" }}>↳</span><ObjectLink n={reportsTo[0]} />
      {reportsTo.length > 1 && <span className="shrink-0 tabular-nums" data-scope-more-managers>+{reportsTo.length - 1}</span>}
    </span>
  );
}

/** The role's own actions: pin, clean chat, the plain session view, pause and retire. */
function RoleMenu({ role, pinned, cleanChat, canEdit, paused, onSessionView, onPause, onRetire }: {
  role: OrgRole | null; pinned: boolean; cleanChat: { on: boolean; onToggle: () => void } | null; canEdit: boolean; paused: boolean;
  onSessionView?: () => void; onPause: () => void; onRetire: () => void;
}) {
  if (!role && !onSessionView) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={HEAD_ICON} style={{ color: "var(--sol-text-muted)" }} aria-label="Role actions: pin to header, clean chat, session view, pause or retire" data-scope-actions>
          <MoreHorizontal className="w-4 h-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[200px]">
        {onSessionView && (
          <DropdownMenuItem onSelect={onSessionView} data-seat-session-view>
            <MessagesSquare className="w-3.5 h-3.5" />
            <span>Session view</span>
          </DropdownMenuItem>
        )}
        {role && (
          <DropdownMenuItem onSelect={() => toggleHeaderPin("role", role._id)} data-scope-action="pin">
            {pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
            <span>{pinned ? "Unpin from header" : "Pin to header"}</span>
          </DropdownMenuItem>
        )}
        {cleanChat && (
          <DropdownMenuItem onSelect={cleanChat.onToggle} data-scope-action="clean-chat">
            <MessageCircle className="w-3.5 h-3.5" />
            <span className="flex-1">Clean chat</span>
            {cleanChat.on && <Check className="w-3.5 h-3.5" aria-label="on" />}
          </DropdownMenuItem>
        )}
        {role && canEdit && (<>
          <DropdownMenuItem onSelect={onPause} data-scope-action="pause">
            {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            <span>{paused ? "Resume role" : "Pause role"}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onRetire} style={{ color: "var(--sol-red)" }} data-scope-action="retire">
            <Archive className="w-3.5 h-3.5" />
            <span>Retire role…</span>
          </DropdownMenuItem>
        </>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The header's control for the panel beside the conversation (F4.1). */
function PanelToggle({ open, root, onClick }: { open: boolean; root: boolean; onClick: () => void }) {
  const Icon = open ? PanelRightClose : PanelRightOpen;
  const tip = open ? "Close the panel" : root ? "Open the panel: activity, work, sessions, decisions" : "Open the panel: overview, work, sessions, decisions, triggers, settings";
  return (
    <ShortcutTooltip label={tip} side="bottom">
      <button
        type="button"
        onClick={onClick}
        className={cn(HEAD_ICON, open && "bg-sol-bg-highlight/60")}
        style={{ color: open ? "var(--sol-text)" : "var(--sol-text-muted)" }}
        aria-pressed={open}
        aria-label={tip}
        data-scope-panel-toggle={open ? "open" : "closed"}
      >
        <Icon className="w-4 h-4" />
      </button>
    </ShortcutTooltip>
  );
}

const HEAD_ICON = "shrink-0 inline-flex items-center justify-center w-7 h-7 rounded-md transition-colors hover:bg-sol-bg-highlight/70";

/** A role that has not started yet (F4.1): say what it looks after, and
 *  offer the one gesture that makes sense. An empty composer would go nowhere. */
function ScopeUnseated({ role, tree, canEdit, hostName, busy, onProvision, onOpenBoard }: { role: OrgRole; tree: OrgTree; canEdit: boolean; hostName: string; busy: boolean; onProvision: () => void; onOpenBoard: () => void }) {
  const { names: owns, whole } = areaOf(role);
  const charter = (role.charter ?? "").split("\n").map((l) => l.trim()).find(Boolean);
  const retired = role.status === "retired";
  return (
    <div className="flex-1 min-h-0 flex items-center justify-center px-6" data-scope-unseated={role.short_id}>
      <div className="max-w-md w-full text-center">
        <RoleFace role={role} size={56} className="mx-auto mb-4" />
        <h2 className="text-[17px] font-semibold tracking-tight" style={{ fontFamily: "var(--font-serif)" }}>{retired ? `${role.name} is retired` : `${role.name} has not started yet`}</h2>
        <p className="mt-2 text-[13px] leading-relaxed" style={{ color: "var(--sol-text-muted)" }}>
          {charter ? charter : owns.length > 0 ? `This role looks after ${owns.join(", ")}.` : whole ? "This role looks after the whole workspace." : "This role has no area of its own: it runs its check and answers what it is asked."}
          {charter && owns.length > 0 && <> It looks after {owns.join(", ")}.</>}
          {" "}It reports to <span style={{ color: "var(--sol-text)" }}>{roleManagerNames(tree, role)}</span>.
        </p>
        {retired ? (
          <p className="mt-3 text-[12.5px]" style={{ color: "var(--sol-text-dim)" }}>Its work is still in the panel beside this page.</p>
        ) : canEdit ? (
          <>
            <p className="mt-3 text-[12.5px]" style={{ color: "var(--sol-text-dim)" }}>Start it and this page becomes a conversation with it: ask for something here and it answers or starts a session for the work.</p>
            <button type="button" onClick={onProvision} disabled={busy} className="mt-4 h-9 px-4 rounded-lg text-[13px] font-semibold disabled:opacity-60 hover:brightness-110 transition-colors" style={{ background: "var(--sol-violet)", color: "var(--sol-bg)" }} data-scope-provision>
              {busy ? "Starting…" : `Start ${role.name}`}
            </button>
          </>
        ) : (
          <p className="mt-3 text-[12.5px]" style={{ color: "var(--sol-text-dim)" }} data-scope-ask-host>Ask {hostName} to start it; until then its work is in the panel beside this page.</p>
        )}
        <button type="button" onClick={onOpenBoard} className="mt-3 text-[12px] underline-offset-2 hover:underline" style={{ color: "var(--sol-violet)" }}>Open the panel</button>
      </div>
    </div>
  );
}
