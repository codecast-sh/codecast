"use client";
// Where the code runs, over the changes list and at the end of the Track (docs/architecture/changes.md CH13): one tile a
// deploy target, or a project in a personal workspace. A press picks it, and the page dims what does not go there. Nothing
// here acts on a target: its arrow opens its own page, where it is rolled back, paused and sent.
import { memo } from "react";
import Link from "next/link";
import { ArrowUpRight, Loader2, Pause, X } from "lucide-react";
import { useLocale, useT } from "../../hooks/useI18n";
import { useTileSays } from "../../hooks/useTileSays";
import type { TargetTile } from "../../lib/changes/targetStrip";
import { formatRelativeTimeFor } from "../../lib/conversationFormat";
import "./targetStrip.css";

function Mark({ tone }: { tone: TargetTile["tone"] }) {
  if (tone === "going") return <Loader2 className="tgs-mark animate-spin motion-reduce:animate-none" aria-hidden />;
  if (tone === "paused") return <Pause className="tgs-mark" aria-hidden />;
  if (tone === "failed") return <X className="tgs-mark" strokeWidth={3} aria-hidden />;
  return <i className="tgs-dot" aria-hidden />;
}

const Tile = memo(function Tile({ tile, picked, onPick, now }: { tile: TargetTile; picked: boolean; onPick: (key: string | null) => void; now: number }) {
  const t = useT();
  const locale = useLocale();
  const says = useTileSays()(tile);
  const name = tile.internal ? t("internal") : tile.name;
  return (
    <li className="tgs-tile" data-tone={tile.tone} data-picked={picked ? "" : undefined} data-change-target={tile.key}>
      <button type="button" className="tgs-pick" aria-pressed={picked} onClick={() => onPick(picked ? null : tile.key)} title={[tile.about, tile.paused_by && t("paused by {name}", { name: tile.paused_by })].filter(Boolean).join("\n") || undefined}>
        <span className="tgs-name"><Mark tone={tile.tone} /><b>{name}</b>{tile.repository ? <small>{tile.repository}</small> : null}</span>
        <span className="tgs-says">{says}</span>
      </button>
      {tile.live_at ? <time className="tgs-when" dateTime={new Date(tile.live_at).toISOString()} title={t("Live since {time}", { time: new Date(tile.live_at).toLocaleString(locale) })}>{formatRelativeTimeFor(tile.live_at, now, locale)}</time> : null}
      <Link href={tile.href} className="tgs-open" aria-label={t("Open {name}", { name })} title={t("Open {name}", { name })} data-change-target-open><ArrowUpRight aria-hidden /></Link>
    </li>
  );
});

export function TargetStrip({ tiles, picked, onPick, now, stacked = false }: {
  tiles: ReadonlyArray<TargetTile>;
  picked: string | null;
  onPick: (key: string | null) => void;
  now: number;
  /** One under another, as the Track's last column. */
  stacked?: boolean;
}) {
  const t = useT();
  if (!tiles.length) return null;
  return (
    <ul className="tgs" data-stacked={stacked ? "" : undefined} aria-label={t("Where it runs")} data-change-targets={tiles.length}>
      {tiles.map((x) => <Tile key={x.key} tile={x} picked={picked === x.key} onPick={onPick} now={now} />)}
    </ul>
  );
}
