"use client";
// One change on its way, drawn the same by the Deploys page's list and its track (deploys.md DP22, DP23): whose it is,
// the session it is with, where it stands, and what opening it shows.
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import { entityRoute } from "@codecast/shared/entities";
import { memberName } from "../../hooks/useSessionOwners";
import { useT } from "../../hooks/useI18n";
import { teamMembersOf } from "../../lib/activeTeam";
import { runWordTarget, stepper, type StepState } from "../../lib/deploys/board";
import { wayWords, type OnItsWay } from "../../lib/deploys/commits";
import { spanWords, type Span } from "../../lib/deploys/forecast";
import { drivenSteps, evidenceOf, pulseOf, sessionNow, type ChangeStatus } from "../../lib/deploys/status";
import type { SessionAsk } from "../../lib/ship/sessionAsk";
import { useInboxStore } from "../../store/inboxStore";
import { AuthorAvatar } from "../entityDisplay";
import { EntityIdPill } from "../EntityIdPill";
import { ChangeFacts, RunDetails } from "./ChangeFacts";
import { RunWord } from "./ShippingColumn";
import "./commitLine.css";

/** What a view needs beside the change itself to draw it. */
export type RunSetting = { ask: SessionAsk | null; pulse: ShipPulse | null; reading: boolean; queue: Parameters<typeof evidenceOf>[2]; repository: string; owner: string; now: number };

export const runTitle = (r: ShippingRun): string | null => r.change_title ?? r.task_title ?? r.change_short_id ?? r.task_short_id ?? null;
export const runHref = (r: ShippingRun): string => (r.change_short_id && entityRoute("change", r.change_short_id)) || (r.task_short_id ? `/tasks/${r.task_short_id}` : `/workflows/runs/${r._id}`);

/** A change's steps as drawn; one held on purpose waits, it did not fail. */
export const marksOf = (r: ShippingRun, status: ChangeStatus): StepState[] =>
  drivenSteps(r, status) ?? (status.kind === "held" ? stepper(r).map((s) => (s === "failed" || s === "active" ? "waiting" : s)) : stepper(r));

/** The session a change is with, what it last did, and where the change's words lead. */
export function runNow(x: OnItsWay, o: Pick<RunSetting, "ask" | "pulse" | "now">) {
  const { run: r, status } = x;
  const life = pulseOf(o.pulse, r._id, o.now);
  const session = sessionNow(r, life, o.now);
  return { ...wayWords(r, status), to: runWordTarget(r, o.ask), life, session, with_: session?.id ?? (r.stand_in ? null : r.spawner_conversation_id) };
}

/** Whose a change is: their face and name; a name alone for someone off the team's roster. */
export function Who({ id, name }: { id: string | null; name?: string | null }) {
  const person = useInboxStore((s) => (id ? (teamMembersOf(s) as any[]).find((m) => String(m._id) === id) ?? null : null));
  const say = person ? memberName(person) : name;
  if (!say) return null;
  return <span className="cln-who" data-commit-who={id ?? ""}><AuthorAvatar name={say} avatar={person?.image || person?.github_avatar_url} size={16} />{say.split(" ")[0]}</span>;
}

/** Where a change stands, in words that open what it waits on when that is a decision or a session. */
export const RunWords = ({ word, to }: { word: string; to: ReturnType<typeof runWordTarget> }) => (to ? <RunWord to={to} word={word} /> : <>{word}</>);

/** What opening a change shows. */
export function RunBody({ x, ask, pulse, reading, queue, repository, now }: { x: OnItsWay } & RunSetting) {
  const t = useT();
  const { run: r, status } = x;
  const { life, with_ } = runNow(x, { ask, pulse, now });
  return (
    <>
      <TaskWords id={r.task_id} />
      <ChangeFacts status={status} evidence={evidenceOf(r, now, queue)} />
      {x.main ? <Forecast main={x.main} live={x.live} /> : null}
      <div className="cln-refs">
        {r.origin_conversation_id && r.origin_conversation_id !== with_ ? <span>{t("Filed from")} <EntityIdPill type="session" id={r.origin_conversation_id} wide /></span> : null}
        {r.pr ? <EntityIdPill type="pr" id={`${r.pr.repository || repository}#${r.pr.number}`} idLabel={`#${r.pr.number}`} certain compact bare /> : null}
      </div>
      <RunDetails run={r} life={life} reading={reading} now={now} />
    </>
  );
}

function Forecast({ main, live }: { main: Span; live: Span | null }) {
  const t = useT();
  return <dl className="dpp-facts" data-commit-forecast><dt>{t("On main in")}</dt><dd>{spanWords(main)}</dd>{live ? <><dt>{t("Live in")}</dt><dd>{spanWords(live)}</dd></> : null}</dl>;
}

/** What the change is for, in its task's own words, when the store holds them. */
function TaskWords({ id }: { id: string | null }) {
  const text = useInboxStore((s) => (id ? (s.tasks as Record<string, { description?: string }>)?.[id]?.description ?? null : null));
  return text?.trim() ? <p className="cln-text" data-commit-task>{text.trim()}</p> : null;
}
