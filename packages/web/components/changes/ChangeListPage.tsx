"use client";
// /changes: every code change of the workspace, from its first edit to live (docs/architecture/changes.md CH13), and
// where the code runs. As a list: what waits on someone, then every change by how near it is to live, then what shipped
// and what closed. As a track: the same changes across the way to live (ChangeTrackView). A change with a record and one
// worked out from a branch, a pull request or a commit are one list.
import { useRef, useState } from "react";
import { AlertTriangle, RotateCw, SearchX, SquarePen } from "lucide-react";
import { useChangeList, type ChangeList } from "../../hooks/useChangeList";
import { useChangeListFilters } from "../../hooks/useChangeListFilters";
import { useChangeListReads } from "../../hooks/useChangeListReads";
import { useChangesView, type ChangesView } from "../../hooks/useChangesView";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useT } from "../../hooks/useI18n";
import { useOlderChanges } from "../../hooks/useOlderChanges";
import { retryFailedQueries } from "../../hooks/useQueryNoThrow";
import { useStays } from "../../hooks/useStays";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { NO_FILTERS, filtering, type ChangeListFilters } from "../../lib/changes/listGroups";
import type { TargetTile } from "../../lib/changes/targetStrip";
import { TYPE_ICON } from "../../lib/entityCardAccent";
import { useInboxStore } from "../../store/inboxStore";
import { SegmentedToggle } from "../SegmentedToggle";
import { EmptyState } from "../ui/empty-state";
import { PageFrame, PageHeader } from "../ui/page-header";
import { Skeleton } from "../ui/skeleton";
import { ChangeListFeeds } from "./ChangeListFeeds";
import { ChangeListFilterBar } from "./ChangeListFilters";
import { More, OpenGroup, PastGroup, type Older } from "./ChangeListGroup";
import { ChangeTrackView } from "./ChangeTrackView";
import { TargetStrip } from "./TargetStrip";
import { useChangeListKeys } from "./useChangeListKeys";
import "./changeList.css";

const Icon = TYPE_ICON.change;

function Cold() {
  const t = useT();
  return (
    <div role="status" aria-label={t("Loading changes")} aria-busy="true" className="chl-cold" data-change-cold>
      {[62, 48, 70, 40, 56].map((w) => <div key={w} className="chl-row" aria-hidden><Skeleton className="chl-glyph" /><Skeleton className="chl-cold-title" style={{ width: `${w}%`, height: 12 }} /><Skeleton className="chl-cold-meta" /><Skeleton className="chl-cold-state" /></div>)}
    </div>
  );
}

/** Nothing could be read: asks again. `secondary`: the way out of the filters, when some are on. */
function Unread({ secondary }: { secondary?: { label: string; onClick: () => void } }) {
  const t = useT();
  return <EmptyState icon={AlertTriangle} title={t("Changes can't be read right now")} action={{ label: t("Try again"), onClick: () => retryFailedQueries(), icon: RotateCw }} secondary={secondary} />;
}

/** No change anywhere yet: a session is where one starts. */
function NoneYet() {
  const t = useT();
  const openCompose = useInboxStore((s) => s.openCompose);
  return <EmptyState icon={Icon} title={t("No changes yet")} action={{ label: t("New session"), onClick: () => openCompose(), icon: SquarePen }} />;
}

/** The groups under one choice of filters, or, where they keep nothing, whether anything older matches. */
function Groups({ list, filters, now, picked, onClear }: { list: ChangeList; filters: ChangeListFilters; now: number; picked: TargetTile | null; onClear: () => void }) {
  const t = useT();
  const held = (id: string) => list.groups.find((g) => g.id === id)?.changes.length ?? 0;
  const past: Record<"shipped" | "closed", Older> = { shipped: useOlderChanges("shipped", filters.repository, held("shipped")), closed: useOlderChanges("closed", filters.repository, held("closed")) };
  // A picked task's changes are read whole, and a server without the records has nothing older to give.
  const whole = list.whole || list.failed || !!filters.task;
  const ended = (id: "shipped" | "closed") => whole || past[id].done;
  const behind = !ended("shipped") || !ended("closed");

  // Filtered to nothing, it reads back by itself before it says so: what matches may have ended long ago.
  const none = !list.shown;
  const seeks = none && list.answered && behind;
  const [sought, setSought] = useState(false);
  const [pressed, setPressed] = useState(false);
  const seek = () => { for (const id of ["shipped", "closed"] as const) if (!ended(id)) past[id].older(); };
  useWatchEffect(() => { if (seeks && !sought) { setSought(true); seek(); } }, [seeks, sought]); // eslint-disable-line react-hooks/exhaustive-deps -- reads back by itself once; a press reads on
  const loading = past.shipped.loading || past.closed.loading;
  const sure = useStays(none && list.answered && (!seeks || sought) && (!loading || pressed));
  if (none) {
    if (!sure) return <Cold />;
    const lost = list.failed || past.shipped.failed || past.closed.failed;
    const clear = { label: t("Clear filters"), onClick: onClear };
    return (
      <div>
        {lost ? <Unread secondary={clear} /> : <EmptyState icon={SearchX} title={t("No changes match")} action={clear} />}
        {behind ? <More hidden={0} busy={loading} failed={past.shipped.failed || past.closed.failed} onPress={() => { setPressed(true); seek(); }} /> : null}
      </div>
    );
  }
  const several = list.repositories.length > 1 && !filters.repository;
  return (
    <>
      {list.groups.map((group) => {
        const drawn = { group, list, repository: several, now, picked };
        return group.id === "shipped" || group.id === "closed"
          ? <PastGroup key={group.id} older={past[group.id]} ended={ended(group.id)} {...drawn} />
          : <OpenGroup key={group.id} {...drawn} />;
      })}
    </>
  );
}

export function ChangeListPage() {
  const t = useT();
  const [filters, setFilters] = useChangeListFilters();
  const reads = useChangeListReads();
  const list = useChangeList(filters, reads);
  const now = useCoarseNow(60_000);
  const root = useRef<HTMLDivElement>(null);
  useChangeListKeys(root);
  const { view, target, setView, setTarget } = useChangesView();
  const picked = list.tiles.find((x) => x.key === target) ?? null;
  const narrowed = filtering(filters);
  const lost = list.failed || list.partial;

  const sure = useStays(!list.total && list.answered);

  const tracked = view === "track" && list.shown > 0;

  let body: React.ReactNode;
  if (!list.total && !sure) body = <Cold />;
  else if (!list.total && !narrowed) body = lost ? <Unread /> : <NoneYet />;
  else {
    body = (
      <>
        {lost && list.shown ? (
          <p className="chl-note" role="status" data-change-failed>
            <AlertTriangle aria-hidden />{t("Some changes can't be read right now")}
            <button type="button" onClick={() => retryFailedQueries()} aria-label={t("Try again")} title={t("Try again")} data-change-retry><RotateCw aria-hidden /></button>
          </p>
        ) : null}
        {tracked
          ? <ChangeTrackView list={list} now={now} picked={picked} onPick={setTarget} onList={() => setView("list")} />
          : <Groups key={`${filters.mine}|${filters.repository}|${filters.task}`} list={list} filters={filters} now={now} picked={picked} onClear={() => setFilters(NO_FILTERS)} />}
      </>
    );
  }
  const bar = list.total || narrowed ? <ChangeListFilterBar filters={filters} onChange={setFilters} list={list} /> : null;
  const column = view === "track" ? "chl-col chl-col--wide" : "chl-col";
  const tabs = list.total ? <SegmentedToggle value={view} onChange={(v) => setView(v as ChangesView)} items={[{ key: "list", label: t("List") }, { key: "track", label: t("Track") }]} /> : null;
  return (
    <PageFrame
      header={<PageHeader title="Changes" icon={Icon} tabs={tabs} actions={bar} legacy={<header className="chl-head"><h1><Icon aria-hidden />{t("Changes")}</h1>{tabs}{bar}</header>} />}
      legacyScroll="h-full min-h-0 overflow-y-auto bg-sol-bg" legacyScrollProps={{ "data-main-scroll": "" }}
      legacyColumn={column} column={column}
    >
      <div ref={root} className="chl" data-change-list data-faceless={list.personal ? "" : undefined}>
        {/* The one way to a target's own page, so it stands whatever became of the changes. The track draws its own. */}
        {tracked ? null : <TargetStrip tiles={list.tiles} picked={picked?.key ?? null} onPick={setTarget} now={now} />}
        {body}
      </div>
      <ChangeListFeeds feeds={list.feeds} report={reads.report} />
    </PageFrame>
  );
}
