import { useMemo } from "react";
import { ArrowUpLeft, X } from "lucide-react";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { Overview } from "@codecast/convex/convex/lib/sessionOverviewShape";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useLocale, useT } from "../../hooks/useI18n";
import { useSessionOverview } from "../../hooks/useSessionOverview";
import { useInboxStore } from "../../store/inboxStore";
import { buildNavigatorRows, mergeNavigatorSources } from "../../lib/messageNavigator";
import { threadStateView, THREAD_STATE_STATUS_META } from "../../lib/threadState";
import type { ConversationData } from "./types";

type Step = Overview["steps"][number];

export function SessionOverview({ conversation, close, jump }: {
  conversation: ConversationData;
  close: () => void;
  jump: (id: string, at: number) => void;
}) {
  const id = conversation._id;
  const t = useT();
  const locale = useLocale();
  const now = useCoarseNow(30_000);
  const { overview, busy, failed, retry } = useSessionOverview(id);
  const cached = useInboxStore(s => s.userMessages[id]);
  const steps = useMemo(() => {
    const prompts = buildNavigatorRows(mergeNavigatorSources(cached, conversation.messages ?? []))
      .filter(m => m.kind === "user" && (!overview || m.timestamp > overview.through))
      .map(m => ({ id: m._id as Id<"messages">, at: m.timestamp, text: m.display, human: true }));
    return [...(overview?.steps ?? []), ...prompts];
  }, [cached, conversation.messages, overview]);
  const state = threadStateView(conversation, conversation.message_count ?? conversation.messages?.length ?? 0, now);
  const status = state?.status && THREAD_STATE_STATUS_META[state.status];
  const pending = steps.some(s => overview && s.at > overview.through);
  const headline = state?.cardLine || (!pending && overview?.now);
  const detail = headline && overview?.now !== headline && !pending ? overview?.now : null;
  const first = steps.find(s => s.human);
  // English follows the reader's own region, as the transcript's stamps do.
  const [day, clock] = useMemo(() => {
    const region = locale === "en" ? undefined : locale;
    return [
      new Intl.DateTimeFormat(region, { month: "short", day: "numeric" }),
      new Intl.DateTimeFormat(region, { hour: "numeric", minute: "2-digit" }),
    ];
  }, [locale]);
  const eyebrow = status?.label ?? (busy ? t("Updating") : pending ? t("New request") : headline ? t("Latest update") : t("Session"));
  return (
    <aside aria-label={t("Session overview")} className="flex h-full min-w-0 flex-col bg-sol-bg-alt text-sol-text">
      <div className="flex items-center justify-between px-5 pt-3 pb-2">
        <h2 className="text-ui font-semibold">{t("Session overview")}</h2>
        <button type="button" className="p-1 rounded text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight" onClick={close} aria-label={t("Dismiss overview")}><X size={16} /></button>
      </div>
      <div className="overflow-y-auto min-h-0 px-5 pb-6 [overflow-wrap:anywhere]" data-session-narrative>
        <div className="pt-4 pb-5 border-b border-sol-border/40">
          <div className="flex gap-2 items-center text-mark font-semibold uppercase tracking-wider" style={{ color: status?.color ?? "var(--sol-text-muted)" }}>
            <span className="w-2 h-2 rounded-full bg-current" />{eyebrow}
          </div>
          <h3 className="mt-2 text-title font-semibold tracking-tight text-balance">{headline || conversation.title || t("New session")}</h3>
          {detail && <p className="mt-2 text-ui leading-relaxed text-sol-text-muted">{detail}</p>}
          {failed && (
            <p role="status" className="mt-3 flex items-baseline gap-2 text-meta text-sol-text-muted">
              {overview ? t("The summary could not be updated.") : t("The summary could not be written.")}
              <button type="button" className="font-medium text-sol-blue hover:underline" onClick={retry}>{t("Try again")}</button>
            </p>
          )}
        </div>
        <ol className="pt-5">
          {steps.map((step, index) => (
            <TimelineStep key={step.id + index} step={step}
              label={step === first ? t("Original request") : step.human ? t("Follow-up") : t("Progress")}
              last={index === steps.length - 1}
              time={!index || day.format(steps[index - 1].at) !== day.format(step.at) ? `${day.format(step.at)} · ${clock.format(step.at)}` : clock.format(step.at)}
              jumpTitle={t("Jump to message")}
              draft={!overview || step.at > overview.through} jump={jump} />
          ))}
        </ol>
        {!steps.length && <p className="text-meta text-sol-text-muted">{busy ? t("Reading the session…") : t("No requests to show yet.")}</p>}
      </div>
    </aside>
  );
}

function TimelineStep({ step, label, time, jumpTitle, last, draft, jump }: {
  step: Step;
  label: string;
  time: string;
  jumpTitle: string;
  last: boolean;
  draft: boolean;
  jump: (id: string, at: number) => void;
}) {
  return <li className="relative pl-5 pb-5 last:pb-0">
    {!last && <span aria-hidden className="absolute left-[4px] top-2 -bottom-2 w-px bg-sol-border/60" />}
    <span className={`absolute left-0 top-1 h-[9px] w-[9px] rounded-full ring-[3px] ring-sol-bg-alt ${step.human ? "bg-sol-blue" : "border-2 border-sol-text-dim bg-sol-bg-alt"}`} />
    <button type="button" className="group block w-full text-left rounded-md hover:bg-sol-bg-highlight/40 hover:ring-4 hover:ring-sol-bg-highlight/40" onClick={() => jump(step.id, step.at)} title={jumpTitle}>
      <span className="flex items-center gap-2 text-meta">
        <span className={step.human ? "font-semibold text-sol-blue" : "font-medium text-sol-text-muted"}>{label}</span>
        <time className="text-sol-text-dim tabular-nums" title={new Date(step.at).toLocaleString()}>{time}</time>
        <ArrowUpLeft size={13} className="ml-auto opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
      </span>
      <span className={`mt-1 ${draft ? "line-clamp-5" : "block"} text-ui leading-relaxed ${step.human ? "text-sol-text" : "text-sol-text-muted"}`}>{step.text}</span>
    </button>
  </li>;
}
