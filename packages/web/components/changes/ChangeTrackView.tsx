"use client";
// The changes page's Track (docs/architecture/changes.md CH13): the list's changes across the way to live, one column a
// stage and the deploy targets at the end. It draws what the list holds (lib/changes/trackColumns), and like the list
// nothing in it acts on a change: a card opens it.
import { memo, useState } from "react";
import Link from "next/link";
import { CircleCheck } from "lucide-react";
import type { ChangeList } from "../../hooks/useChangeList";
import { useLocale, useT } from "../../hooks/useI18n";
import { nowTicks } from "../../lib/changes/lifecycle";
import { changeHref, changeTitle, needsSomeone, rowTime } from "../../lib/changes/listGroups";
import { landTurn } from "../../lib/changes/stand";
import { inTarget, type TargetTile } from "../../lib/changes/targetStrip";
import { trackColumns, type TrackColumn } from "../../lib/changes/trackColumns";
import { formatRelativeTimeFor } from "../../lib/conversationFormat";
import type { RepoChange } from "../../hooks/useChangesOf";
import { EmptyState } from "../ui/empty-state";
import { HoverCard } from "../ui/HoverCard";
import { More } from "./ChangeListGroup";
import { Journey, Writers } from "./ChangeListRow";
import { TargetStrip } from "./TargetStrip";
import "./changeTrack.css";

/** Cards a column opens with. Each press doubles them. */
const SLICE = 8;

/** The machine of a `folder · machine` place. The card's title has the folder or branch already, and a column has no room for both. */
const machineOf = (where: string): string => where.split(" · ").at(-1)!;

const Card = memo(function Card({ change, reading, away, now }: { change: RepoChange; reading: boolean; away: boolean; now: number }) {
  const t = useT();
  const locale = useLocale();
  const { lifecycle } = change;
  const title = changeTitle(change);
  const href = changeHref(change);
  const turn = reading ? null : landTurn(change);
  const at = !reading && nowTicks(lifecycle.now) ? lifecycle.now.since! : rowTime(change);
  const word = reading ? null : t(lifecycle.now.word);
  const off = away ? <span className="sr-only">, {t("not for this target")}</span> : null;
  return (
    <li className="ctk-card" data-tone={reading ? undefined : lifecycle.now.tone} data-stuck={!reading && needsSomeone(change) ? "" : undefined} data-away={away ? "" : undefined} data-change-card={change.record?.short_id ?? change.key}>
      <p className="ctk-title" title={title}>
        {turn ? <span className="ctk-turn">{turn}</span> : null}
        {href ? <Link href={href} data-change-link>{title}{off}</Link> : <>{title}{off}</>}
      </p>
      <p className="ctk-meta">
        {word ? <HoverCard card={<Journey change={change} />} side="bottom" align="start" className="w-[340px] p-0" triggerClassName="ctk-word">{word}</HoverCard> : null}
        <span className="ctk-from"><Writers change={change} title={title} />{!change.writers.length && change.where ? <span className="chl-place" title={change.where}>{machineOf(change.where)}</span> : null}</span>
        {at ? <time dateTime={new Date(at).toISOString()}>{formatRelativeTimeFor(at, now, locale)}</time> : null}
      </p>
    </li>
  );
});

function Column({ column, list, picked, now }: { column: TrackColumn; list: ChangeList; picked: TargetTile | null; now: number }) {
  const t = useT();
  const [limit, setLimit] = useState(SLICE);
  const { changes } = column;
  // What goes to the picked target comes first, so a long column never folds it away.
  const drawn = picked ? [...changes].sort((a, b) => Number(inTarget(b, picked)) - Number(inTarget(a, picked))) : changes;
  const hidden = changes.length - limit;
  return (
    <section className="ctk-col" data-place={column.id} data-moves={changes.length > column.stuck ? "" : undefined} aria-label={t(column.label)} data-change-column={column.id}>
      <h2>{t(column.label)}{changes.length ? <span>{changes.length}</span> : null}</h2>
      <ul>{drawn.slice(0, limit).map((c) => <Card key={c.key} change={c} reading={list.reading.has(c.key)} away={!inTarget(c, picked)} now={now} />)}</ul>
      {hidden > 0 ? <More hidden={hidden} onPress={() => setLimit(limit * 2)} /> : null}
    </section>
  );
}

export function ChangeTrackView({ list, picked, onPick, onList, now }: { list: ChangeList; picked: TargetTile | null; onPick: (key: string | null) => void; /** Opens the list, where what shipped and closed is. */ onList: () => void; now: number }) {
  const t = useT();
  const columns = trackColumns(list.groups);
  if (!columns.some((c) => c.changes.length)) {
    return (
      <>
        <TargetStrip tiles={list.tiles} picked={picked?.key ?? null} onPick={onPick} now={now} />
        <EmptyState icon={CircleCheck} title={t("Nothing on its way")} action={{ label: t("List"), onClick: onList }} />
      </>
    );
  }
  return (
    <div className="ctk" data-change-track data-columns={columns.length}>
      {columns.map((c) => <Column key={c.id} column={c} list={list} picked={picked} now={now} />)}
      {list.tiles.length ? (
        <section className="ctk-col ctk-live" data-place="live" aria-label={t("Live")}>
          <h2>{t("Live")}</h2>
          <TargetStrip tiles={list.tiles} picked={picked?.key ?? null} onPick={onPick} now={now} stacked />
        </section>
      ) : null}
    </div>
  );
}
