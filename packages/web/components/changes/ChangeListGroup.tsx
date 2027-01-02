"use client";
// One group of the changes list (docs/architecture/changes.md CH13): its heading, which folds it, its first rows, and
// the rest a press away. Shipped and Closed go on into the records once every row held is drawn.
import { useId, useState } from "react";
import { ChevronDown, ChevronRight, Loader2, RotateCcw } from "lucide-react";
import type { ChangeList } from "../../hooks/useChangeList";
import type { useOlderChanges } from "../../hooks/useOlderChanges";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { saidCount } from "../../lib/changes/listGroups";
import { inTarget, type TargetTile } from "../../lib/changes/targetStrip";
import { ChangeListRow } from "./ChangeListRow";

export type ListGroup = ChangeList["groups"][number];
type Drawn = { group: ListGroup; list: ChangeList; repository: boolean; now: number; /** The target picked on the page: what does not go there steps back. */ picked: TargetTile | null };

/** Rows a group opens with, and adds on each press. */
const SLICE = 25;

function Group({ group, list, repository, now, picked, open, onFold, count, limit, foot }: Drawn & { open: boolean; onFold: () => void; count: string | null; limit: number; foot: React.ReactNode }) {
  const t = useT();
  const id = useId();
  const label = t(group.label);
  return (
    <section className="chl-group" data-tone={group.tone} data-change-group={group.id} aria-labelledby={id}>
      <h2 className="chl-group-h">
        <button type="button" id={id} className="chl-fold" aria-expanded={open} onClick={onFold} data-change-fold={group.id}>
          <ChevronRight className="chl-chevron" aria-hidden /><i aria-hidden />{label}{count ? <span className="chl-count">{count}</span> : null}
        </button>
      </h2>
      {open ? (
        <>
          <ul className="chl-rows" aria-label={label}>
            {group.changes.slice(0, limit).map((c) => (
              <ChangeListRow key={c.key} change={c} task={list.people.taskOf(c)} face={list.personal ? null : list.people.faceOf(c)} repository={repository} reading={list.reading.has(c.key)} away={!inTarget(c, picked)} now={now} />
            ))}
          </ul>
          {foot}
        </>
      ) : null}
    </section>
  );
}

export function More({ hidden, onPress, busy = false, failed = false }: { hidden: number; onPress: () => void; busy?: boolean; failed?: boolean }) {
  const t = useT();
  const name = failed ? t("Older changes can't be read right now. Try again") : hidden ? t("{count, plural, one {Show # more change} other {Show # more changes}}", { count: hidden }) : t("Show older changes");
  const Icon = busy ? Loader2 : failed ? RotateCcw : ChevronDown;
  return (
    <button type="button" className="chl-more" onClick={onPress} disabled={busy} aria-busy={busy || undefined} aria-label={name} title={name} data-change-more={failed ? "failed" : hidden ? "held" : "older"}>
      <Icon className={busy ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden />{hidden ? <span aria-hidden>{hidden}</span> : null}
    </button>
  );
}

/** A group of changes still on their way: everything there is of it is held. */
export function OpenGroup({ group, ...rest }: Drawn) {
  const [open, setOpen] = useState(!group.folded);
  const [limit, setLimit] = useState(SLICE);
  const hidden = group.changes.length - limit;
  if (!group.changes.length) return null;
  const said = saidCount(group, rest.list.reading);
  return <Group group={group} {...rest} open={open} onFold={() => setOpen(!open)} count={said ? String(said) : null} limit={limit} foot={hidden > 0 ? <More hidden={hidden} onPress={() => setLimit(limit + SLICE)} /> : null} />;
}

export type Older = ReturnType<typeof useOlderChanges>;

/** Shipped or Closed: the held rows, then the records behind them. `ended`: there is nothing behind them to read. */
export function PastGroup({ older, ended, group, list, ...rest }: Drawn & { older: Older; ended: boolean }) {
  const [picked, setPicked] = useState<boolean | null>(null);
  const [limit, setLimit] = useState(SLICE);
  const held = group.changes.length;
  const open = picked ?? !group.folded;
  // Opened with nothing held, it asks at once rather than open on nothing.
  const asks = open && !held && !ended && !older.failed && list.ready;
  useWatchEffect(() => { if (asks) older.older(); }, [asks]); // eslint-disable-line react-hooks/exhaustive-deps -- asks once each time it opens empty
  // One with nothing is drawn only while there may be something behind it; one the reader opened stays, and says none.
  if (!held && picked === null && (ended || !list.ready)) return null;
  const hidden = Math.max(0, held - limit);
  const more = () => {
    setLimit(limit + SLICE);
    if (!hidden) older.older();
  };
  const foot = hidden || !ended ? <More hidden={hidden} busy={!hidden && older.loading} failed={!hidden && older.failed} onPress={more} /> : null;
  return <Group group={group} list={list} {...rest} open={open} onFold={() => setPicked(!open)} count={held ? `${held}${ended ? "" : "+"}` : ended ? "0" : null} limit={limit} foot={foot} />;
}
