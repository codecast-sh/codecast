"use client";

// The agent dock: a pill on the screen's edge with one dot per live agent,
// and beside it a card for whichever one needs you. It renders in its own
// see-through window (main.js "The agent dock", route /agent-dock).
//
// Everything it shows is the inbox, read from the same places the inbox reads:
//   the dots    the mine-scoped placement (useMinePlacement), one per row in
//               the questions, needs-input, working and done buckets
//   the card    the attention list: the decision queue first (polls,
//               permission prompts, `cast decide`), then rows waiting on you,
//               then finished ones. Answering goes through useDecisionAnswer,
//               the decision card's own model, and a reply through the real
//               session composer, so a message sent from the dock is the same
//               message sent from the conversation.
//
// Answer, Hide and Done are HELD for two seconds before they commit: the
// card shows what is about to happen with a draining bar, and Esc takes it
// back. A dock answers in one keystroke, which makes a wrong keystroke cheap
// to make; the hold makes it cheap to undo, without the agent ever seeing the
// answer it was not meant to get.
import { useCallback, useMemo, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { toast } from "sonner";
import { ArrowUp, Camera, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, EyeOff, Fingerprint, Inbox, Plus, Settings2, X } from "lucide-react";
import { NOT_CONFIRMED } from "@codecast/shared/contracts/secrets";
import { getProjectName, useInboxStore, type InboxSession } from "../../store/inboxStore";
import { useMinePlacement } from "../../hooks/useNeedsInputCount";
import { useDecisionQueue, lastAssistantText } from "../../hooks/useDecisionQueue";
import { useDecisionAnswer } from "../../hooks/useDecisionAnswer";
import { usePriorityCardIds } from "../../hooks/usePriorityCardIds";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useEventListener } from "../../hooks/useEventListener";
import { keyBelongsElsewhere } from "../../shortcuts/keyOwnership";
import { formatTimeAgo } from "../../lib/messageNavigator";
import { sendToSession } from "../../lib/sendToSession";
import { compressImage } from "../../lib/compressImage";
import { uploadBlobToStorage } from "../../lib/uploadBlob";
import type { QueueItem } from "../../lib/decisionQueue";
import {
  agentDockCapture,
  agentDockCompose,
  agentDockContentSize,
  agentDockFocus,
  agentDockInteractive,
  agentDockOpen,
  getAgentDock,
  setAgentDock,
  onAgentDockConfig,
  onAgentDockSummon,
  type AgentDockEdge,
} from "../../lib/desktopAgentDock";
import { PermissionStack } from "../PermissionCard";
import { SessionPrewarm } from "../SessionPrewarm";
import { MarkdownRenderer } from "../tools/MarkdownRenderer";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { HOLD_MS, nextEntryId, type DockDot, type DockEntry } from "./dockModel";
import { killWithCloseAdvice } from "../../store/undoActions";
import { killReviewIn } from "../consequential/killReview";
import type { SwitchLedger } from "../consequential/ConsequentialSwitch";
import "./agentDock.css";
import { Button } from "../ui/button";

export function AgentDock() {
  const placed = useMinePlacement();
  const queue = useDecisionQueue();
  // A priority card is its person's, never its session's ask: the dock does not list it as one.
  const cardIds = usePriorityCardIds();
  const [edge, setEdge] = useState<AgentDockEdge>("right");
  const [minimized, setMinimized] = useState(false);
  useMountEffect(() => {
    const apply = (c: { edge: AgentDockEdge; minimized: boolean } | null) => {
      if (!c) return;
      setEdge(c.edge);
      setMinimized(c.minimized);
    };
    void getAgentDock().then(apply);
    return onAgentDockConfig(apply);
  });
  // Minimized, the pill is just the inbox button; the card still opens from
  // it. The shell keeps the setting (and the tray's checkmark) in step.
  const minimize = (on: boolean) => {
    setMinimized(on);
    void setAgentDock({ minimized: on });
  };

  // The attention list, in the order the card walks it.
  const entries = useMemo<DockEntry[]>(() => {
    if (!placed) return [];
    const seen = new Set<string>();
    const out: DockEntry[] = [];
    const push = (e: DockEntry) => { if (!seen.has(e.id)) { seen.add(e.id); out.push(e); } };
    for (const item of queue) if (!item.heldByRole && item.session && !(item.decisionId && cardIds.has(item.decisionId))) push({ id: item.conversationId, kind: "ask", session: item.session, item });
    for (const s of [...placed.questions, ...placed.needsInput]) push({ id: s._id, kind: "waiting", session: s });
    for (const s of placed.done) push({ id: s._id, kind: "done", session: s });
    return out;
  }, [placed, queue, cardIds]);

  // One dot per live agent: what needs you on top, then what is running,
  // then what finished. Capped so the pill never runs down the screen.
  const dots = useMemo<DockDot[]>(() => {
    if (!placed) return [];
    const rows: Array<[InboxSession, DockDot["state"]]> = [
      ...[...placed.questions, ...placed.needsInput].map((s) => [s, "needs"] as [InboxSession, DockDot["state"]]),
      ...placed.working.map((s) => [s, "working"] as [InboxSession, DockDot["state"]]),
      ...placed.done.map((s) => [s, "done"] as [InboxSession, DockDot["state"]]),
    ];
    const seen = new Set<string>();
    return rows
      .filter(([s]) => (seen.has(s._id) ? false : (seen.add(s._id), true)))
      .slice(0, 12)
      .map(([s, state]) => ({ id: s._id, state, title: s.title || "Untitled" }));
  }, [placed]);

  const [openId, setOpenId] = useState<string | null>(null);
  const open = openId !== null;
  // A dot for a working agent opens it too, though it is in no attention
  // bucket: the card then shows that one session ahead of the list.
  const sessions = useInboxStore((s) => s.sessions);
  const current: DockEntry | null = useMemo(() => {
    if (!openId) return null;
    const hit = entries.find((e) => e.id === openId);
    if (hit) return hit;
    const s = sessions[openId];
    return s ? { id: openId, kind: "working", session: s } : null;
  }, [openId, entries, sessions]);

  const openCard = useCallback((id?: string) => {
    const target = id ?? entries[0]?.id ?? null;
    setOpenId(target ?? "__empty");
  }, [entries]);
  const close = useCallback(() => setOpenId(null), []);

  // The card takes the keyboard while it is open and gives it back on close.
  useWatchEffect(() => { agentDockFocus(open); }, [open]);
  useWatchEffect(() => onAgentDockSummon(() => openCard()), [openCard]);

  // The window is exactly as big as what it draws.
  const rootRef = useRef<HTMLDivElement | null>(null);
  useWatchEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const report = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) agentDockContentSize({ width: Math.ceil(r.width), height: Math.ceil(r.height) });
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const needs = entries.filter((e) => e.kind !== "done").length;
  const hover = { onPointerEnter: () => agentDockInteractive(true), onPointerLeave: () => agentDockInteractive(false) };

  return (
    <div
      ref={rootRef}
      className={`agent-dock dark inline-flex items-start gap-2 px-4 pb-8 pt-3 text-sol-text ${edge === "left" ? "flex-row-reverse" : "flex-row"}`}
    >
      {open && (
        <div {...hover}>
          {current ? (
            <DockCard
              key={current.id}
              entry={current}
              entries={entries}
              onGo={(id) => setOpenId(id)}
              onClose={close}
            />
          ) : (
            <AllClear onClose={close} />
          )}
        </div>
      )}
      <div {...hover} className="group/pill flex flex-col items-center gap-1.5 select-none">
        <PillButton label={needs ? `${needs} waiting on you` : "Inbox"} onClick={() => (open ? close() : openCard())} badge={needs > 0}>
          <Inbox className="h-[15px] w-[15px]" />
        </PillButton>
        {minimized && (
          <button
            title="Show every agent"
            aria-label="Show every agent"
            onClick={() => minimize(false)}
            className="dock-glass flex h-5 w-8 items-center justify-center rounded-full text-sol-text-dim opacity-0 transition-opacity hover:text-sol-text group-hover/pill:opacity-100 focus-visible:opacity-100"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
        )}
        {!minimized && dots.length > 0 && (
          <div className="dock-glass flex flex-col items-center gap-[7px] rounded-full px-[7px] py-2.5">
            {dots.map((d) => (
              <button
                key={d.id}
                title={d.title}
                onClick={() => openCard(d.id)}
                className={`flex h-3 w-3 items-center justify-center rounded-full transition-transform hover:scale-125 ${openId === d.id ? "ring-1 ring-white/60 ring-offset-1 ring-offset-transparent" : ""}`}
              >
                <DotGlyph state={d.state} />
              </button>
            ))}
          </div>
        )}
        {!minimized && <div className="dock-glass flex flex-col items-center gap-1 rounded-full p-1">
          <PillButton bare label="New agent" onClick={agentDockCompose}><Plus className="h-[15px] w-[15px]" /></PillButton>
          <PillButton
            bare
            label="Screenshot a region, then reply with it"
            onClick={async () => {
              const shot = await agentDockCapture();
              if (shot) pendingShot.current = shot;
              if (shot) openCard(openId && openId !== "__empty" ? openId : undefined);
            }}
          >
            <Camera className="h-[15px] w-[15px]" />
          </PillButton>
          <PillButton bare label="Dock settings" onClick={() => agentDockOpen("/settings/desktop")}><Settings2 className="h-[15px] w-[15px]" /></PillButton>
          <PillButton bare label="Minimize to the inbox button" onClick={() => minimize(true)}><ChevronUp className="h-[15px] w-[15px]" /></PillButton>
          <PillButton bare label="Hide the dock (bring it back from the menu bar or Settings)" onClick={() => void setAgentDock({ enabled: false })}><EyeOff className="h-[15px] w-[15px]" /></PillButton>
        </div>}
      </div>
    </div>
  );
}

// A reply: the framed screenshots upload first (shrunk the way a pasted image
// is), then the message goes out with them through the composer's send path.
async function reply(convex: ReturnType<typeof useConvex>, conversationId: string, text: string, shots: string[]) {
  const ids: string[] = [];
  for (const url of shots) {
    const blob = await (await fetch(url)).blob();
    const file = await compressImage(new File([blob], "screenshot.png", { type: "image/png" }));
    const id = await uploadBlobToStorage(convex, file, file.type);
    if (id) ids.push(id);
  }
  sendToSession(conversationId, text, ids);
}

// A framed screenshot waiting for the next composer that mounts. Module state
// on purpose: the card that takes it may not exist yet when the picker returns.
const pendingShot: { current: string | null } = { current: null };

function DotGlyph({ state }: { state: DockDot["state"] }) {
  if (state === "working") {
    return <span className="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-sol-blue border-t-transparent" />;
  }
  return <span className={`h-2 w-2 rounded-full ${state === "needs" ? "bg-sol-orange shadow-[0_0_6px] shadow-sol-orange/70" : "bg-sol-green"}`} />;
}

function PillButton({ children, label, onClick, badge, bare }: { children: React.ReactNode; label: string; onClick: () => void; badge?: boolean; bare?: boolean }) {
  return (
    <button
      title={label}
      aria-label={label}
      onClick={onClick}
      className={`relative flex h-8 w-8 items-center justify-center rounded-full text-sol-text-muted transition-colors hover:text-sol-text ${bare ? "hover:bg-white/10" : "dock-glass"}`}
    >
      {children}
      {badge && <span className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-sol-orange" />}
    </button>
  );
}

function AllClear({ onClose }: { onClose: () => void }) {
  useCardKeys({ onClose });
  return (
    <div className="dock-glass dock-card flex w-[300px] items-center justify-between rounded-2xl px-4 py-3 text-sm">
      <span className="text-sol-text-muted">Nothing is waiting on you.</span>
      <button onClick={onClose} className="text-sol-text-dim hover:text-sol-text"><X className="h-4 w-4" /></button>
    </div>
  );
}

type Held = { label: string; tone: "ok" | "kill" | "quiet"; /** False when it did not go through and the card stays. */ commit: () => unknown; picked?: number };

function DockCard({ entry, entries, onGo, onClose }: { entry: DockEntry; entries: DockEntry[]; onGo: (id: string | null) => void; onClose: () => void }) {
  const { session } = entry;
  const item: QueueItem | null = entry.kind === "ask" ? entry.item ?? null : null;
  const decision = useDecisionAnswer(item);
  const stashSession = useInboxStore((s) => s.stashSession);
  const convex = useConvex();
  const messages = useInboxStore((s) => s.messages[entry.id]);
  const now = useCoarseNow(30_000);

  const position = entries.findIndex((e) => e.id === entry.id);
  const prevId = position > 0 ? entries[position - 1].id : null;
  const nextId = position >= 0 ? entries[position + 1]?.id ?? null : entries[0]?.id ?? null;

  // The hold: what is about to happen, committed when the bar drains, taken
  // back by Esc. The card moves on to the next entry the moment it commits.
  const [held, setHeld] = useState<Held | null>(null);
  const after = useMemo(() => nextEntryId(entries, entry.id), [entries, entry.id]);
  useWatchEffect(() => {
    if (!held) return;
    const t = setTimeout(() => {
      if (held.commit() === false) setHeld(null);
      else onGo(after);
    }, HOLD_MS);
    return () => clearTimeout(t);
  }, [held, after, onGo]);
  const hold = useCallback((h: Held) => setHeld((cur) => cur ?? h), []);

  const options = useMemo(
    () => (item && !decision.isInfraDialog && !decision.isPermissionCard ? decision.options : []),
    [item, decision.isInfraDialog, decision.isPermissionCard, decision.options],
  );
  const answerAt = useCallback((n: number) => {
    const opt = options[n];
    if (!opt) return;
    // A passkey is its own deliberate confirm, so an option that asks for it skips the hold and moves on once confirmed.
    if (decision.gated(opt.index)) {
      void Promise.resolve(decision.answer(opt.index)).then((r) => r !== NOT_CONFIRMED && onGo(after), () => {});
      return;
    }
    hold({ label: `Answered "${opt.label}"`, tone: "ok", commit: () => decision.answer(opt.index), picked: n });
  }, [options, hold, decision, onGo, after]);
  // Hide takes the agent out of the inbox and leaves it working (the inbox's
  // own Hide); on a question it dismisses the question and the agent keeps
  // waiting. Done is the one that stops the agent.
  const discard = useCallback(() => hold({
    label: item ? "Dismissed" : "Hidden",
    tone: "quiet",
    commit: () => (item ? decision.dismiss() : stashSession(entry.id)),
  }), [hold, item, decision, stashSession, entry.id]);
  // What it would lose is read again when the hold ends: a turn or a message
  // that started meanwhile asks too, instead of being cut off unattended.
  const [review, setReview] = useState<SwitchLedger | null>(null);
  const reviewNow = useCallback(() => {
    const st = useInboxStore.getState();
    return killReviewIn(st, [st.sessions[entry.id] ?? session]);
  }, [entry.id, session]);
  const kill = useCallback(() => {
    const losing = reviewNow();
    if (losing) { setReview(losing); return; }
    hold({ label: "Done", tone: "kill", commit: () => {
      const since = reviewNow();
      if (since) { setReview(since); return false; }
      killWithCloseAdvice(entry.id);
    } });
  }, [hold, reviewNow, entry.id]);
  const confirmKill = () => { setReview(null); killWithCloseAdvice(entry.id); onGo(after); };

  useCardKeys({
    onClose: () => (held ? setHeld(null) : review ? setReview(null) : onClose()),
    onPrev: prevId ? () => onGo(prevId) : undefined,
    onNext: nextId ? () => onGo(nextId) : undefined,
    onDigit: held || review ? undefined : answerAt,
    onDiscard: held || review ? undefined : discard,
    onKill: held || item || review ? undefined : kill,
  });

  const project = session.project_path ? getProjectName(session.project_path) : undefined;
  const status = statusLine(entry, decision.isPermissionCard, now);
  const lastUser = useMemo(() => lastUserText(messages as any[]), [messages]);
  const said = entry.kind === "ask" ? decision.recentText : lastAssistantText(messages as any[]) ?? session.idle_summary;

  return (
    <div className="dock-glass dock-card flex w-[380px] flex-col overflow-hidden rounded-[22px]">
      <SessionPrewarm sessionId={entry.id} />
      <div className="flex items-start gap-2 px-4 pt-3.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold">{session.title || "Untitled"}</div>
          <div className="truncate text-xs text-sol-text-dim">
            {status}{project ? ` · ${project}` : ""}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 pt-0.5">
          <span className="mr-1 text-meta tabular-nums text-sol-text-dim">
            {position >= 0 ? `${position + 1} of ${entries.length}` : ""}
          </span>
          <NavButton disabled={!prevId} onClick={() => prevId && onGo(prevId)} label="Previous" keyName="J"><ChevronLeft className="h-3.5 w-3.5" /></NavButton>
          <NavButton disabled={!nextId} onClick={() => nextId && onGo(nextId)} label="Next" keyName="K"><ChevronRight className="h-3.5 w-3.5" /></NavButton>
          <NavButton onClick={onClose} label="Close" keyName="esc"><X className="h-3.5 w-3.5" /></NavButton>
        </div>
      </div>

      <div className="max-h-[420px] overflow-y-auto px-4 pb-1 pt-2.5">
        {lastUser && (
          <div className="mb-2 flex justify-end">
            <div className="line-clamp-2 max-w-[85%] rounded-2xl rounded-br-md bg-sol-blue/80 px-3 py-1.5 text-[13px] text-white">{lastUser}</div>
          </div>
        )}

        {entry.kind === "ask" && decision.isPermissionCard && <PermissionStack permissions={decision.permissions} />}

        {entry.kind === "ask" && !decision.isPermissionCard && (
          <>
            {decision.question && <div className="mb-2 text-[14px] font-semibold leading-snug">{decision.question}</div>}
            {decision.isInfraDialog && (
              <div className="mb-2 text-xs text-sol-text-dim">A usage prompt. Open the agent to handle it.</div>
            )}
            <div className="flex flex-col gap-1">
              {options.map((o, n) => (
                <button
                  key={o.index}
                  disabled={!!held}
                  onClick={() => answerAt(n)}
                  className={`group flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition-colors ${held?.picked === n ? "bg-sol-green/25 text-sol-text" : "bg-white/[0.04] hover:bg-white/[0.09] disabled:opacity-40"}`}
                >
                  <KeyCap size="xs" tone="glass">{n + 1}</KeyCap>
                  <span className="min-w-0">
                    <span className="block">{o.label}</span>
                    {o.description && <span className="block text-xs text-sol-text-dim">{o.description}</span>}
                  </span>
                  {decision.gated(o.index) && <Fingerprint aria-label="Asks for a passkey" className="ml-auto h-3.5 w-3.5 shrink-0 self-center text-sol-text-dim" />}
                </button>
              ))}
            </div>
          </>
        )}

        {entry.kind !== "ask" && said && (
          <div className="dock-said rounded-xl bg-white/[0.05] px-3 py-2 text-[13px] leading-relaxed">
            <MarkdownRenderer content={said} />
          </div>
        )}
      </div>

      {held ? (
        <HeldBar held={held} onUndo={() => setHeld(null)} />
      ) : review ? (
        <DoneReview ledger={review} onKeep={() => setReview(null)} onConfirm={confirmKill} />
      ) : (
        <div className="px-3 pb-3 pt-1.5">
          {entry.kind === "ask" ? (
            decision.takesWords && (
              <DockInput
                placeholder="Type your answer…"
                onSend={(text) => hold({ label: "Answer sent", tone: "ok", commit: () => { if (!decision.answerFreeText(text)) toast("Not sent: this dialog takes only its options"); } })}
              />
            )
          ) : (
            <DockInput
              attach
              placeholder={`Reply to ${session.title || "this agent"}`}
              onSend={(text, shots) => hold({ label: "Message sent", tone: "ok", commit: () => void reply(convex, entry.id, text, shots) })}
            />
          )}
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <button onClick={() => agentDockOpen(`/conversation/${entry.id}`)} className="mr-auto rounded-full px-2.5 py-1 text-xs text-sol-text-dim hover:bg-white/10 hover:text-sol-text">
              Open agent
            </button>
            {!item && (
              <button onClick={kill} title="Stop work and keep the transcript" className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-sol-red hover:bg-sol-red/15">
                Done <KeyCap size="xs" tone="glass">X</KeyCap>
              </button>
            )}
            <button onClick={discard} title={item ? "Dismiss the question; the agent keeps waiting" : "Keep working in the background"} className="flex items-center gap-1.5 rounded-full bg-white/90 px-2.5 py-1 text-xs font-medium text-black hover:bg-white">
              {item ? "Dismiss" : "Hide"} <KeyCap size="xs" tone="onLight">E</KeyCap>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The Done review's facts and its two answers, drawn in the card: the dock's window is only as big as its card. */
export function DoneReview({ ledger, onKeep, onConfirm }: { ledger: SwitchLedger; onKeep: () => void; onConfirm: () => void }) {
  return (
    <div role="alertdialog" aria-label={ledger.name} data-dock-done-review className="mx-3 mb-3 mt-1.5 rounded-xl bg-white/[0.06] px-3 py-2.5 text-[13px]">
      <div className="font-semibold">{ledger.name}</div>
      <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {ledger.rows.map((r) => (
          <div key={r.k} className="contents">
            <dt className="text-sol-text-dim">{r.k}</dt>
            <dd className={`min-w-0 ${r.tone === "warn" ? "text-sol-orange" : "text-sol-text-muted"}`}>{r.v}{r.list?.length ? <span className="block truncate text-sol-text-dim">{r.list.join(", ")}</span> : null}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-2.5 flex justify-end gap-1.5">
        <button onClick={onKeep} className="rounded-full px-2.5 py-1 text-xs text-sol-text-muted hover:bg-white/10 hover:text-sol-text">{ledger.keep ?? "Keep it"}</button>
        <button onClick={onConfirm} data-dock-done-confirm className="rounded-full bg-sol-red/20 px-2.5 py-1 text-xs font-medium text-sol-red hover:bg-sol-red/30">{ledger.confirm}</button>
      </div>
    </div>
  );
}

function HeldBar({ held, onUndo }: { held: Held; onUndo: () => void }) {
  const [drain, setDrain] = useState(false);
  useMountEffect(() => { const r = requestAnimationFrame(() => setDrain(true)); return () => cancelAnimationFrame(r); });
  const dot = held.tone === "kill" ? "bg-sol-red" : held.tone === "ok" ? "bg-sol-green" : "bg-sol-blue";
  return (
    <div className="relative mx-3 mb-3 mt-1.5 overflow-hidden rounded-xl bg-white/[0.06] px-3 py-2.5">
      <div className="flex items-center gap-2.5 text-[13px]">
        <span className={`h-2.5 w-2.5 rounded-full ${dot}`} />
        <span className="flex-1 truncate">{held.label}</span>
        <button onClick={onUndo} className="flex items-center gap-1.5 text-xs text-sol-text-muted hover:text-sol-text">
          <KeyCap size="xs" tone="glass">esc</KeyCap> to undo
        </button>
      </div>
      <div
        className="absolute bottom-0 left-0 h-[2px] bg-sol-blue ease-linear"
        style={{ width: drain ? "0%" : "100%", transitionProperty: "width", transitionDuration: `${HOLD_MS}ms` }}
      />
    </div>
  );
}

// The dock's own input: one field for answering in words and for replying,
// drawn for the dark glass it sits on. Enter sends (through the hold, so Esc
// still takes it back), Shift+Enter is a new line, and it grows with what is
// typed up to a few lines. A reply can carry framed screenshots: the pill's
// camera parks one for the next field that mounts, and the field's own camera
// adds another.
function DockInput({ placeholder, onSend, attach }: { placeholder: string; onSend: (text: string, shots: string[]) => void; attach?: boolean }) {
  const [text, setText] = useState("");
  const [shots, setShots] = useState<string[]>(() => {
    const parked = attach ? pendingShot.current : null;
    pendingShot.current = null;
    return parked ? [parked] : [];
  });
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useMountEffect(() => { ref.current?.focus(); });
  const ready = text.trim().length > 0 || shots.length > 0;
  const send = () => { if (ready) onSend(text.trim(), shots); };
  const grow = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  };
  return (
    <div className="dock-input rounded-2xl bg-white/[0.06] ring-1 ring-white/[0.08] transition-shadow focus-within:bg-white/[0.08] focus-within:ring-white/20">
      {shots.length > 0 && (
        <div className="flex gap-1.5 px-2.5 pt-2.5">
          {shots.map((url, n) => (
            <div key={n} className="group relative h-12 w-16 overflow-hidden rounded-lg ring-1 ring-white/15">
              <img src={url} alt="Screenshot" className="h-full w-full object-cover" />
              <button
                aria-label="Remove screenshot"
                onClick={() => setShots((cur) => cur.filter((_, i) => i !== n))}
                className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white opacity-0 transition-opacity group-hover:opacity-100"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="flex items-end gap-1 p-1.5">
        {attach && (
          <button
            title="Screenshot a region"
            aria-label="Screenshot a region"
            onClick={async () => {
              const shot = await agentDockCapture();
              if (shot) setShots((cur) => [...cur, shot]);
              ref.current?.focus();
            }}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sol-text-dim hover:bg-white/10 hover:text-sol-text"
          >
            <Camera className="h-3.5 w-3.5" />
          </button>
        )}
        <textarea
          ref={ref}
          rows={1}
          value={text}
          onChange={(e) => { setText(e.target.value); grow(e.target); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          placeholder={placeholder}
          className={`min-h-7 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 text-sol-text outline-none placeholder:text-white/35 ${attach ? "" : "pl-2"}`}
        />
        <Button title="Send" aria-label="Send" variant="blue" size="icon-sm" disabled={!ready} onClick={send} className="rounded-full">
          <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.5} />
        </Button>
      </div>
    </div>
  );
}

function NavButton({ children, onClick, label, keyName, disabled }: { children: React.ReactNode; onClick: () => void; label: string; keyName: string; disabled?: boolean }) {
  return (
    <button
      title={`${label} (${keyName})`}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-6 w-6 items-center justify-center rounded-full bg-white/[0.06] text-sol-text-muted hover:bg-white/15 hover:text-sol-text disabled:opacity-30"
    >
      {children}
    </button>
  );
}

// The card's keys. Esc always reaches it; the letters and digits stand down
// while a text field has the caret, so typing a reply never answers a poll.
function useCardKeys(h: { onClose: () => void; onPrev?: () => void; onNext?: () => void; onDigit?: (n: number) => void; onDiscard?: () => void; onKill?: () => void }) {
  const ref = useRef(h);
  ref.current = h;
  const onKey = useCallback((e: KeyboardEvent) => {
    const k = ref.current;
    if (e.key === "Escape") { e.preventDefault(); k.onClose(); return; }
    if (keyBelongsElsewhere(e.target)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "j") k.onPrev?.();
    else if (key === "k") k.onNext?.();
    else if (key === "e") k.onDiscard?.();
    else if (key === "x") k.onKill?.();
    else if (/^[1-9]$/.test(key)) k.onDigit?.(Number(key) - 1);
    else return;
    e.preventDefault();
  }, []);
  useEventListener("keydown", onKey, typeof window === "undefined" ? null : window, { capture: true });
}

function statusLine(entry: DockEntry, permission: boolean, now: number): string {
  if (entry.kind === "ask") return permission ? "Needs your approval" : "Waiting for your answer";
  if (entry.kind === "waiting") return "Waiting on you";
  if (entry.kind === "working") return "Working";
  const at = entry.session.updated_at;
  const ago = at ? formatTimeAgo(at, now) : null;
  return !ago || ago === "now" ? "Finished just now" : /^\d+[mhd]$/.test(ago) ? `Finished ${ago} ago` : `Finished ${ago}`;
}

function lastUserText(raw: any[] | undefined): string | undefined {
  if (!raw?.length) return undefined;
  const sorted = [...raw].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  for (let i = sorted.length - 1; i >= 0; i--) {
    const m = sorted[i];
    if (m.role !== "user") continue;
    const text = (m.content ?? "").trim();
    if (text && !text.startsWith("<")) return text;
  }
  return undefined;
}
