"use client";
// Code changes in Cmd+K (docs/architecture/changes.md CH13): type a change's title, `chg-N`, branch or pull request
// number and open it.
import { memo } from "react";
import { Command as CommandPrimitive } from "cmdk";
import { entityRoute } from "@codecast/shared/entities";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { changeMatchedBy, useChangeSearch } from "../../hooks/useChangeSearch";
import { useChangeReference } from "../../hooks/useChangeReference";
import { useT } from "../../hooks/useI18n";
import { ACCENT, TYPE_ICON } from "../../lib/entityCardAccent";
import { paletteNamedValue } from "../../lib/paletteActions";
import { highlightMatch } from "../../lib/searchHighlight";
import { ShortId } from "../ShortId";
import { ChangeEnd, ChangeSegment } from "./ChangeChip";

const SHOWN = 5;

/**
 * Where a found change stands. A row reads nothing of its own: it says how a change ended from its record, and where one
 * is on its way only while something else keeps that change's read live, never from an old answer. The rest open to it.
 */
export const FoundChangeState = memo(function FoundChangeState({ id }: { id: string }) {
  const { at } = useChangeReference(id, false);
  return at ? <span className="inline-flex flex-shrink-0 items-center text-meta">{at.draws === "track" ? <ChangeSegment lifecycle={at.lifecycle} /> : <ChangeEnd at={at} />}</span> : null;
});

/** What a query can name a change by, besides its title and id. The matcher has already said yes to the query itself. */
const names = (c: CodeChangeRow, query: string | null) => [query, c.branch, c.pr_number ? `#${c.pr_number} ${c.repository ?? ""}#${c.pr_number}` : null].filter(Boolean).join(" ");

export function PaletteChanges({ query, groupClass, itemClass, onOpen }: { query: string; groupClass: string; itemClass: string; onOpen: (path: string) => void }) {
  const t = useT();
  const rows = useChangeSearch(query, SHOWN);
  const Icon = TYPE_ICON.change;
  if (!rows.length) return null;
  return (
    <CommandPrimitive.Group heading={t("Changes")} className={groupClass}>
      {rows.map((c) => {
        const by = changeMatchedBy(c, query);
        return <CommandPrimitive.Item
          key={c._id}
          value={`${paletteNamedValue("__entity__", [c.title, c.short_id], names(c, by && query))}|||${c._id}`}
          data-palette-type="change" data-palette-id={c._id} data-palette-title={c.title} data-palette-short-id={c.short_id}
          onSelect={() => onOpen(entityRoute("change", c.short_id)!)}
          className={itemClass}
        >
          <Icon className={`w-4 h-4 flex-shrink-0 ${ACCENT.change.text}`} aria-hidden />
          <span className="min-w-0 flex-1 flex items-baseline gap-2">
            <span className="truncate">{c.title}</span>
            {by ? <span className="min-w-0 flex-shrink-[3] truncate text-meta text-sol-text-dim" data-matched-by="">{highlightMatch(by, query)}</span> : null}
          </span>
          <FoundChangeState id={c._id} />
          <ShortId id={c.short_id} className="text-meta text-sol-text-dim tabular-nums" />
        </CommandPrimitive.Item>;
      })}
    </CommandPrimitive.Group>
  );
}
