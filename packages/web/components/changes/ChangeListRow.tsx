"use client";
// One change in the changes list (docs/architecture/changes.md CH13): what it changes, where its code is, where it
// stands, whose it is and when it last moved. The whole row opens the change; one with no record opens its pull
// request, its branch or its commit. Its state opens the journey on hover, as the chip does everywhere.
import { memo } from "react";
import Link from "next/link";
import { entityRoute } from "@codecast/shared/entities";
import type { RepoChange } from "../../hooks/useChangesOf";
import type { ChangePerson } from "../../hooks/useChangePeople";
import { useLocale, useT } from "../../hooks/useI18n";
import { useChangeReach } from "../../hooks/useRepoChanges";
import { nowTicks, vehicleName } from "../../lib/changes/lifecycle";
import { changeHref, changeTitle, readableWriters, rowTime, type ChangeTaskRef } from "../../lib/changes/listGroups";
import { changeRowOf } from "../../lib/changes/rows";
import { landTurn } from "../../lib/changes/stand";
import { aboutTime, spanWords } from "../../lib/deploys/forecast";
import { TYPE_ICON } from "../../lib/entityCardAccent";
import { VEHICLE_GLYPH } from "../../lib/changes/vehicleGlyph";
import { formatRelativeTimeFor } from "../../lib/conversationFormat";
import { OwnerAvatar } from "../OwnersBadge";
import { HoverCard } from "../ui/HoverCard";
import { Skeleton } from "../ui/skeleton";
import { ChangeChip, ChangeJourney } from "./ChangeChip";
import { ChangeHoverContent } from "./ChangeHoverContent";
import "./changeList.css";

const Session = TYPE_ICON.session;

export function Journey({ change }: { change: RepoChange }) {
  if (change.record) return <ChangeHoverContent change={change.record} stood={change.lifecycle} stand={change.stand} />;
  const row = changeRowOf(change);
  return <ChangeJourney lifecycle={change.lifecycle} links={row.links} writers={row.writers} stand={change.stand} />;
}

/** The sessions it came from: the one at it last, which opens, and how many more. Uncommitted work nobody here may read only counts them. */
export function Writers({ change, title }: { change: RepoChange; title: string }) {
  const t = useT();
  const first = readableWriters(change)[0];
  const rest = change.writers.length - (first ? 1 : 0);
  // One named as the change is goes by its id.
  const name = first && (first.title!.trim().toLowerCase() === title.trim().toLowerCase() ? first.short_id ?? first.conversation_id?.slice(0, 7) ?? first.title : first.title);
  const loose = change.lifecycle.vehicle.kind === "pass" && !change.record;
  return (
    <>
      {first ? <Link href={first.href!} className="chl-writer" data-state={first.state} title={first.title!} aria-label={t("Its session, {name}", { name: first.title! })} data-change-session><Session aria-hidden />{name}</Link> : null}
      {rest && (first || loose) ? <span className="chl-num">{first ? `+${rest}` : t("{count, plural, one {# session} other {# sessions}}", { count: rest })}</span> : null}
    </>
  );
}

/** Where its code is, less what the title already says. */
function Where({ change, title, repository }: { change: RepoChange; title: string; repository: boolean }) {
  const { branch, pr, shas } = change.refs;
  const { kind } = change.lifecycle.vehicle;
  const code = branch ?? (kind === "pass" ? change.where ?? vehicleName(change.lifecycle.vehicle) : null);
  // The session it came from says more than its branch, whose name is most often the title again.
  const from = readableWriters(change).length > 0;
  const sha = kind === "commit" && !change.record ? shas[0]?.slice(0, 7) : null;
  return (
    <>
      {repository && change.repository ? <span className="chl-repo">{change.repository.split("/").pop()}</span> : null}
      {code && code !== title && !(branch && from) ? <span className={branch ? "chl-branch" : "chl-place"} title={code}>{code}</span> : null}
      {sha && sha !== title ? <span className="chl-sha">{sha}</span> : null}
      {pr && title !== `#${pr}` ? <span className="chl-num">#{pr}</span> : null}
      <Writers change={change} title={title} />
    </>
  );
}

export const ChangeListRow = memo(function ChangeListRow({ change, task, face, repository, reading = false, away = false, now }: {
  change: RepoChange;
  task: ChangeTaskRef | null;
  /** Whose it is; null where every row is the reader's, or nobody is known. */
  face: ChangePerson | null;
  /** Name the repository: the rows are of more than one. */
  repository: boolean;
  /** Where it stands is still being read. */
  reading?: boolean;
  /** It does not go to the target picked on the page. */
  away?: boolean;
  now: number;
}) {
  // The page's one read says where a recorded change stands. A landing no record holds, past the ones the page asks about, is asked for while it is drawn.
  useChangeReach(change.record ? null : change.reach_ref);
  const locale = useLocale();
  const t = useT();
  const { lifecycle, record } = change;
  const Glyph = VEHICLE_GLYPH[lifecycle.vehicle.kind];
  const title = changeTitle(change);
  const href = changeHref(change);
  // One time to a row, in its own column: since when a moving one is where it is, else when it last moved.
  const at = !reading && nowTicks(lifecycle.now) ? lifecycle.now.since! : rowTime(change);
  const state = reading ? t("Still being read") : [t(lifecycle.now.word), lifecycle.now.detail, away && t("not for this target")].filter(Boolean).join(", ");
  const said = <span className="sr-only">, {state}</span>;
  const turn = reading ? null : landTurn(change);
  const live = reading ? null : change.stand?.live;
  const chip = <ChangeChip lifecycle={turn ? { ...lifecycle, now: { ...lifecycle.now, detail: null } } : lifecycle} bare timed={false} hover={false} />;
  return (
    <li className="chl-row" data-tone={reading ? undefined : lifecycle.now.tone} data-away={away ? "" : undefined} data-change-row={record?.short_id ?? change.key}>
      {turn ? <span className="chl-turn" aria-hidden data-change-turn={turn}>{turn}</span> : <Glyph className="chl-glyph" aria-hidden />}
      {href ? <Link href={href} className="chl-title" title={title} data-change-link>{title}{said}</Link> : <span className="chl-title" title={title}>{title}{said}</span>}
      <span className="chl-meta">
        {record ? <span className="chl-num">{record.short_id}</span> : null}
        <Where change={change} title={title} repository={repository} />
        {task?.short_id ? <Link href={entityRoute("task", task.short_id)!} className="chl-task" title={task.title ?? undefined}>{task.short_id}</Link> : null}
        {!reading && change.stand?.decision ? <Link href={entityRoute("decision", change.stand.decision)!} className="chl-task" title={t("The decision it waits for")} data-change-decision>{change.stand.decision}</Link> : null}
      </span>
      <span className="chl-state">
        {reading ? <Skeleton className="chl-cold-state" data-change-reading /> : (
          // Over the row's link for its hover card, so it is that link too; the title already says it to a screen reader.
          <HoverCard card={<Journey change={change} />} side="bottom" align="start" className="w-[340px] p-0" triggerClassName="chl-now">
            {href ? <Link href={href} className="chl-now" tabIndex={-1} aria-hidden data-change-state-link>{chip}</Link> : <span className="chl-now" aria-hidden>{chip}</span>}
          </HoverCard>
        )}
        {live ? <span className="chl-eta" title={t("live in {time}", { time: spanWords(live) })} data-change-eta>{t("live in about {time}", { time: aboutTime(live.mid) })}</span> : null}
      </span>
      {face ? <span className="chl-face" title={face.name}><OwnerAvatar name={face.name} image={face.image} size="w-[18px] h-[18px]" /></span> : null}
      {at ? <time className="chl-when" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString(locale)}>{formatRelativeTimeFor(at, now, locale)}</time> : null}
    </li>
  );
});
