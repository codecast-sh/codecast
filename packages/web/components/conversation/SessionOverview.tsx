import { createContext, useContext, useMemo, useState } from "react";
import { create } from "zustand";
import { ArrowUpLeft, PanelRight, X } from "lucide-react";
import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { Overview } from "@codecast/convex/convex/lib/sessionOverview";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useInboxStore } from "../../store/inboxStore";
import { buildNavigatorRows, mergeNavigatorSources } from "../../lib/messageNavigator";
import { threadStateView, THREAD_STATE_STATUS_META } from "../../lib/threadState";
import type { ConversationData } from "./types";

const preference = "cc.sessionOverview.open";
const usePreference = create<{ open: boolean }>(() => {
  try { return { open: localStorage.getItem(preference) === "1" }; }
  catch { return { open: false }; }
});

export const RolePanel = createContext<null | (() => void)>(null);

export function useOverviewToggle(enabled: boolean) {
  const closeRole = useContext(RolePanel);
  const preferred = usePreference(s => s.open);
  const open = enabled && preferred && !closeRole;
  return useMemo(() => {
    function set(value: boolean) {
      if (value) closeRole?.();
      usePreference.setState({ open: value });
      try { localStorage.setItem(preference, value ? "1" : "0"); } catch { /* In-memory preference remains. */ }
    }
    const label = open ? "Close session overview" : "Open session overview";
    return {
      open,
      close: () => set(false),
      toggle: enabled && <button type="button" aria-label={label} title={label} aria-expanded={open}
        className={`inline-flex items-center justify-center w-7 h-7 rounded-md hover:bg-sol-bg-highlight ${open ? "text-sol-blue bg-sol-blue/10" : "text-sol-text-muted hover:text-sol-text"}`}
        onClick={() => set(!open)}><PanelRight size={16} /></button>,
    };
  }, [open, enabled, closeRole]);
}

function useOverview(conversation_id: Id<"conversations">) {
  const { data } = useQueryNoThrow(api.storyMode.getOverview, { conversation_id });
  const generate = useAction(api.storyMode.generateOverview);
  const due = data?.due;
  const [busy, setBusy] = useState(false);
  useWatchEffect(() => {
    if (due == null) return;
    // Don't start a model call for every session passed while moving through
    // the inbox. A background tab catches up once it becomes visible.
    const deadline = Math.max(Date.now() + 2500, due);
    const start = () => {
      if (document.hidden || Date.now() < deadline) return;
      document.removeEventListener("visibilitychange", start);
      setBusy(true);
      generate({ conversation_id }).catch(() => {}).finally(() => setBusy(false));
    };
    const timer = window.setTimeout(start, deadline - Date.now() + 1);
    document.addEventListener("visibilitychange", start);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", start);
    };
  }, [conversation_id, due, generate]);
  return { overview: data?.overview, busy };
}

type Step = Overview["steps"][number];
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export function SessionOverview({ conversation, close, jump }: {
  conversation: ConversationData;
  close: () => void;
  jump: (id: string, at: number) => void;
}) {
  const id = conversation._id;
  const { overview, busy } = useOverview(id);
  const cached = useInboxStore(s => s.userMessages[id]);
  const steps = useMemo(() => {
    const prompts = buildNavigatorRows(mergeNavigatorSources(cached, conversation.messages ?? []))
      .filter(m => m.kind === "user" && (!overview || m.timestamp > overview.through))
      .map(m => ({ id: m._id as Id<"messages">, at: m.timestamp, text: m.display, human: true }));
    return [...(overview?.steps ?? []), ...prompts];
  }, [cached, conversation.messages, overview]);
  const state = threadStateView(conversation, conversation.message_count ?? conversation.messages?.length ?? 0, Date.now());
  const status = state?.status && THREAD_STATE_STATUS_META[state.status];
  const pending = steps.some(s => overview && s.at > overview.through);
  const headline = state?.cardLine || (!pending && overview?.now);
  const detail = headline && overview?.now !== headline && !pending ? overview?.now : null;
  const first = steps.find(s => s.human);
  return (
    <aside aria-label="Session overview" className="flex h-full min-w-0 flex-col bg-sol-bg-alt text-sol-text">
      <div className="flex items-center justify-between px-5 pt-3 pb-2">
        <h2 className="text-[13px] font-semibold">Session overview</h2>
        <button type="button" className="p-1 rounded text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight" onClick={close} aria-label="Dismiss overview"><X size={16} /></button>
      </div>
      <div className="overflow-y-auto min-h-0 px-5 pb-6 [overflow-wrap:anywhere]" data-session-narrative>
        <div className="pt-4 pb-5 border-b border-sol-border/40">
          <div className="flex gap-2 items-center text-[11px] font-semibold uppercase tracking-wider" style={{ color: status?.color ?? "var(--sol-text-muted)" }}>
            <span className="w-2 h-2 rounded-full bg-current" />{status?.label ?? (busy ? "Updating" : pending ? "New request" : headline ? "Latest update" : "Session")}
          </div>
          <h3 className="mt-2 text-[19px] font-semibold leading-[1.35] tracking-tight text-balance">{headline || conversation.title || "New session"}</h3>
          {detail && <p className="mt-2 text-[13px] leading-relaxed text-sol-text-muted">{detail}</p>}
        </div>
        <ol className="pt-5">
          {steps.map((step, index) => (
            <TimelineStep key={step.id + index} step={step} first={step === first}
              last={index === steps.length - 1}
              showDay={!index || day.format(steps[index - 1].at) !== day.format(step.at)}
              draft={!overview || step.at > overview.through} jump={jump} />
          ))}
        </ol>
        {!steps.length && <p className="text-xs text-sol-text-muted">{busy ? "Reading the session…" : "No requests to show yet."}</p>}
      </div>
    </aside>
  );
}

function TimelineStep({ step, first, last, showDay, draft, jump }: {
  step: Step;
  first: boolean;
  last: boolean;
  showDay: boolean;
  draft: boolean;
  jump: (id: string, at: number) => void;
}) {
  const label = first ? "Original request" : step.human ? "Follow-up" : "Progress";
  return <li className="relative pl-5 pb-5 last:pb-0">
    {!last && <span aria-hidden className="absolute left-[4px] top-2 -bottom-2 w-px bg-sol-border/60" />}
    <span className={`absolute left-0 top-1 h-[9px] w-[9px] rounded-full ring-[3px] ring-sol-bg-alt ${step.human ? "bg-sol-blue" : "border-2 border-sol-text-dim bg-sol-bg-alt"}`} />
    <button type="button" className="group block w-full text-left rounded-md hover:bg-sol-bg-highlight/40 hover:ring-4 hover:ring-sol-bg-highlight/40" onClick={() => jump(step.id, step.at)} title="Jump to message">
      <span className="flex items-center gap-2 text-[11px] leading-4">
        <span className={step.human ? "font-semibold text-sol-blue" : "font-medium text-sol-text-muted"}>{label}</span>
        <time className="text-sol-text-dim tabular-nums" title={new Date(step.at).toLocaleString()}>{showDay && `${day.format(step.at)} · `}{clock.format(step.at)}</time>
        <ArrowUpLeft size={13} className="ml-auto opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
      </span>
      <span className={`mt-1 ${draft ? "line-clamp-5" : "block"} text-[13px] leading-[1.55] ${step.human ? "text-sol-text" : "text-sol-text-muted"}`}>{step.text}</span>
    </button>
  </li>;
}
