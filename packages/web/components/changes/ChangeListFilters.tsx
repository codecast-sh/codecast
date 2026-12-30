"use client";
// The changes list's filters (docs/architecture/changes.md CH13): the reader's own, one repository, one task. They ride
// the address, and the page opens on the ones the reader last chose.
import { useMemo } from "react";
import { UserRound, X } from "lucide-react";
import type { ChangeList } from "../../hooks/useChangeList";
import { useT } from "../../hooks/useI18n";
import { NO_FILTERS, filtering, type ChangeListFilters as Filters } from "../../lib/changes/listGroups";
import { SelectBox } from "../ui/select-box";

/** A select's options, the picked one among them though no row names it. */
const withPicked = (options: string[], picked: string | null) => (picked && !options.includes(picked) ? [picked, ...options] : options);

export function ChangeListFilterBar({ filters, onChange, list }: { filters: Filters; onChange: (next: Filters) => void; list: ChangeList }) {
  const t = useT();
  const repositories = withPicked(list.repositories, filters.repository);
  const titles = useMemo(() => new Map(list.tasks.map((x) => [x.short_id!, x.title])), [list.tasks]);
  const tasks = withPicked([...titles.keys()], filters.task);
  return (
    <div className="chl-filters" role="group" aria-label={t("Filters")}>
      {list.personal ? null : <button type="button" className="chl-mine" aria-pressed={filters.mine} onClick={() => onChange({ ...filters, mine: !filters.mine })} data-change-mine><UserRound aria-hidden />{t("Mine")}</button>}
      {repositories.length > 1 || filters.repository ? (
        <SelectBox variant="bare" value={filters.repository ?? ""} onChange={(e) => onChange({ ...filters, repository: e.target.value || null })} aria-label={t("Repository")} data-on={filters.repository ? "" : undefined} data-change-repo>
          <option value="">{t("All repositories")}</option>
          {repositories.map((r) => <option key={r} value={r}>{r}</option>)}
        </SelectBox>
      ) : null}
      {tasks.length ? (
        <SelectBox variant="bare" wrapperClassName="chl-task-pick" value={filters.task ?? ""} onChange={(e) => onChange({ ...filters, task: e.target.value || null })} aria-label={t("Task")} data-on={filters.task ? "" : undefined} data-change-task>
          <option value="">{t("All tasks")}</option>
          {tasks.map((id) => <option key={id} value={id}>{titles.get(id) ? `${id} ${titles.get(id)}` : id}</option>)}
        </SelectBox>
      ) : null}
      {filtering(filters) ? <button type="button" className="chl-clear" onClick={() => onChange(NO_FILTERS)} aria-label={t("Clear filters")} title={t("Clear filters")} data-change-clear><X aria-hidden /></button> : null}
    </div>
  );
}
