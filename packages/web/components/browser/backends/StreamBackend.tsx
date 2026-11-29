"use client";
// The tab an agent is driving, as a pane on the stage.
//
// The transport, the frame and the control surface are BrowserStream's; this
// file is the part that only makes sense inside a pane: it turns the route's
// session uuid into a conversation and the machine that conversation runs on,
// it puts the stream's own verbs (drive, reconnect, raise the real tab) in the
// pane's address strip, and it translates the stream's status into the states
// the pane already knows how to paint.
//
// Which machine matters more here than anywhere else. A watch pane persists
// with its tab, so it can be restored on a different machine from the one that
// drove the browser — and a stream only exists on the machine whose daemon
// owns the tab. Saying WHICH machine, and whose, is the difference between a
// pane that looks broken and one that tells you where to open it.

import { useCallback, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowUpRight, Monitor, RotateCw } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "../../../hooks/useQueryNoThrow";
import { useInboxStore } from "../../../store/inboxStore";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { deviceDisplayName } from "../../DeviceBadge";
import type { SessionMachine } from "../../tmuxAttach";
import { missingTabMessage, type BrowserStreamReport } from "../../../lib/browserWatch";
import { BrowserStream } from "../BrowserStream";
import { WatchAddress, WheelButton } from "../watchControls";
import { useBrowserTabActions } from "../../../hooks/useBrowserTabActions";
import { browserRowMapOf, lastBrowserPageOf } from "../../../hooks/useBrowserAndWakeRows";
import type { BackendProps, PaneStripAction } from "./types";
import { hasHostScreen, openHostScreen } from "../../../lib/hostScreen";

export function StreamBackend({
  source,
  focused,
  reloadToken,
  onTitle,
  onUrl,
  onState,
  onActions,
}: BackendProps) {
  const sessionUuid = source.kind === "watch" ? source.sessionUuid : "";

  // The route names the session by its uuid; everything else about it is
  // already in the store, so this is a read, not another subscription. A
  // scalar signature keeps the churny sessions collection from re-rendering
  // the pane three times a second for fields it does not show.
  const session = useInboxStore(
    useShallow((s) => {
      const row = sessionUuid
        ? (s.sessions[sessionUuid] ?? Object.values(s.sessions).find((r) => r.session_id === sessionUuid))
        : undefined;
      return {
        convId: row?._id ?? null,
        tmuxSession: row?.tmux_session ?? null,
        title: row?.title ?? null,
      };
    }),
  );

  // Enrichment, so useQueryNoThrow (the header-outage rule): without an answer
  // we still try local discovery, which is right on a one-machine setup.
  const machineQuery = useQueryNoThrow(
    api.devices.getConversationMachine,
    session.convId ? ({ conversation_id: session.convId as any } as any) : "skip",
  );
  const machine = machineQuery.data as SessionMachine | null | undefined;
  // A session the store has never heard of has no conversation to ask about;
  // that is settled too, and the local daemon is the honest thing to try.
  const machineSettled = !session.convId || machine !== undefined || !!machineQuery.error;
  const machineName = machine ? deviceDisplayName(machine as any) : null;

  const [report, setReport] = useState<BrowserStreamReport>({
    status: { kind: "connecting" },
    tab: null,
    controlAvailable: false,
    hasFrame: false,
    nav: null,
  });
  const [control, setControl] = useState(false);
  const [retry, setRetry] = useState(0);
  const screenDevice = hasHostScreen(machine) ? machine!.device_id : null;
  const openScreen = useCallback(() => { if (screenDevice) openHostScreen(screenDevice); }, [screenDevice]);
  const redial = useCallback(() => setRetry((n) => n + 1), []);

  // The page the transcript last put the browser on. A stream that finds no
  // tab names none, and this is what a reopen brings back.
  const messages = useInboxStore((s) => (session.convId ? s.messages[session.convId] : undefined));
  const lastPage = useMemo(() => (messages ? lastBrowserPageOf(browserRowMapOf(messages)) : null), [messages]);

  const status = report.status;
  const failed = status.kind === "failed" ? status : null;
  const tabUrl = report.tab?.url ?? null;
  const pageUrl = tabUrl ?? lastPage?.url ?? null;
  const tabActions = useBrowserTabActions(
    { tabId: report.tab?.id ?? null, url: pageUrl },
    { sessionUuid, tmuxSession: session.tmuxSession },
    redial,
  );
  const tabNote = tabActions.state.kind === "note" ? tabActions.state.text : null;

  // The pane paints the states; this is the translation. A stream that failed
  // is an `error` with the sentence already written (lib/browserWatch), except
  // for the one case the pane can say better than the daemon: no tab at all,
  // which is about a session and its last page, not about a socket.
  const paneState = useMemo(() => {
    if (!failed) {
      return status.kind === "connecting"
        ? ({ kind: "loading" } as const)
        : // Not opaque: unlike a cross-origin frame, the stream knows exactly
          // what it is showing — the daemon names the tab.
          ({ kind: "ready", opaque: false } as const);
    }
    const message =
      failed.tabGone && !failed.capped
        ? missingTabMessage(session.title, pageUrl)
        : failed.message;
    return { kind: "error", message, ...(tabNote ? { detail: tabNote } : {}) } as const;
  }, [failed, status.kind, session.title, pageUrl, tabNote]);

  useWatchEffect(() => onState(paneState), [paneState, onState]);

  // The strip's verbs: reconnect and raise the real tab. The wheel is not one
  // of them: it is drawn over the frame with its label and state (the shared
  // WheelButton), because a handoff should read the same here as in the dock,
  // and the strip only has room for an icon.
  const live = status.kind === "live";
  const bySession = !!(sessionUuid || session.tmuxSession);
  const offerReopen = !!failed?.tabGone && !!pageUrl && bySession;
  // No page to bring back: the person names one, and it opens as the session.
  const offerOpen = !!failed?.tabGone && !pageUrl && bySession;
  const busy = tabActions.state.kind === "busy";
  // The latest reopen, read when pressed: the hook hands back a new function
  // each render, and the verbs below re-register only on what they show.
  const reopenRef = useRef(tabActions.reopen);
  reopenRef.current = tabActions.reopen;
  useWatchEffect(() => {
    if (!onActions) return;
    const actions: PaneStripAction[] = [];
    actions.push({
      icon: <RotateCw className="w-3 h-3" />,
      label: failed?.capped ? "Resume the stream" : "Reconnect the stream",
      onClick: redial,
    });
    if (offerReopen || tabActions.tabId) {
      actions.push({
        icon: <ArrowUpRight className="w-3.5 h-3.5" />,
        label: offerReopen
          ? `Reopen ${pageUrl} in the agent's browser`
          : "Raise this tab in the agent's browser",
        active: busy,
        onClick: offerReopen ? () => reopenRef.current() : tabActions.focus,
        ...(offerReopen && { card: busy ? "Reopening…" : "Reopen the page" }),
      });
    } else if (offerOpen) {
      actions.push({
        icon: <ArrowUpRight className="w-3.5 h-3.5" />,
        label: "Open a page in the agent's browser",
        card: "Open a page",
        openAddress: { onOpen: (url) => reopenRef.current(url), busy },
        // The strip has no room for a field; its icon puts the caret in the card's.
        onClick: () => document.querySelector<HTMLInputElement>('input[name="address"]')?.focus(),
      });
    }
    if (screenDevice) {
      actions.push({
        icon: <Monitor className="w-3 h-3" />,
        label: "Open the host's whole screen: windows, dialogs and popups outside this tab",
        onClick: openScreen,
      });
    }
    onActions(actions);
    // The backend owns its verbs, so it takes them away too. The pane cannot:
    // a child's effects run before its parent's, so a reset in the pane on
    // mount would wipe the first set this effect just registered.
    return () => onActions([]);
  }, [
    onActions,
    failed?.capped,
    offerReopen,
    offerOpen,
    pageUrl,
    tabActions.tabId,
    busy,
    redial,
    screenDevice,
    openScreen,
  ]);

  return (
    <div className="absolute inset-0 bg-sol-bg-inset">
      {status.kind !== "live" && !failed && !report.hasFrame && <ViewportSkeleton />}
      <BrowserStream
        sessionUuid={sessionUuid}
        tmuxSession={session.tmuxSession}
        machine={machine ?? null}
        machineSettled={machineSettled}
        paneActive={focused}
        control={control}
        reloadToken={reloadToken + retry}
        onState={setReport}
        onTitle={onTitle}
        onUrl={onUrl}
        onReleaseControl={() => setControl(false)}
      />
      {live && (
        // One row over the frame: the status line on the left, the wheel on
        // the right. The row itself lets pointer events through to the
        // control surface; only its two children catch them.
        <div className="absolute top-2 left-2 right-2 flex items-center gap-2 pointer-events-none">
          <span
            className="min-w-0 inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-full bg-sol-bg/75 border border-sol-border/40 text-meta font-mono tracking-wider text-sol-text-dim backdrop-blur-sm pointer-events-auto"
            title={
              machineName
                ? `Streaming from ${machineName}, the machine this agent's browser runs on`
                : "Streaming from the machine this agent's browser runs on"
            }
          >
            <span className="w-1.5 h-1.5 rounded-full bg-sol-red animate-pulse motion-reduce:animate-none flex-shrink-0" />
            <span className="text-sol-red">LIVE</span>
            {machineName && <span className="max-w-[120px] truncate">{machineName}</span>}
            {/* The strip above already shows the address; this line only picks it
                up once the agent navigates, so the flash has somewhere to land. */}
            {report.nav && tabUrl && <WatchAddress url={tabUrl} nav={report.nav} className="min-w-0 tracking-normal" />}
          </span>
          {report.controlAvailable && (
            <span className="ml-auto flex-shrink-0 pointer-events-auto">
              <WheelButton on={control} onToggle={() => setControl((v) => !v)} floating />
            </span>
          )}
        </div>
      )}
      {tabNote && !failed && (
        <span className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded bg-sol-bg/85 border border-sol-red/30 text-meta font-mono text-sol-red/80">
          {tabNote}
        </span>
      )}
    </div>
  );
}

/**
 * What a browser looks like before the first frame: the shape of the thing
 * being dialed, not a spinner. A screencast opens in about a second, and a
 * spinner for one second reads as an error starting; an empty viewport reads
 * as a browser about to show something, which is what is true.
 */
function ViewportSkeleton() {
  return (
    <div className="absolute inset-0 flex items-center justify-center p-6">
      <div className="w-full max-w-[520px] rounded-md border border-sol-border/40 overflow-hidden animate-pulse motion-reduce:animate-none">
        <div className="flex items-center gap-1.5 h-6 px-2 bg-sol-bg-alt/40 border-b border-sol-border/30">
          <span className="w-1.5 h-1.5 rounded-full bg-sol-text-dim/30" />
          <span className="w-1.5 h-1.5 rounded-full bg-sol-text-dim/30" />
          <span className="w-1.5 h-1.5 rounded-full bg-sol-text-dim/30" />
          <span className="ml-1.5 h-2 flex-1 max-w-[180px] rounded bg-sol-text-dim/15" />
        </div>
        <div className="p-3 flex flex-col gap-2 bg-sol-bg-alt/20">
          <span className="h-2.5 w-1/3 rounded bg-sol-text-dim/15" />
          <span className="h-2 w-4/5 rounded bg-sol-text-dim/10" />
          <span className="h-2 w-2/3 rounded bg-sol-text-dim/10" />
          <span className="h-16 w-full rounded bg-sol-text-dim/[0.07]" />
        </div>
      </div>
    </div>
  );
}
