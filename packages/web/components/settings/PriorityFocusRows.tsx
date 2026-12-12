"use client";
// Settings › Notifications › "Only my top priorities"
// (shared/contracts/priorityFocus). The switch, how many of each list ring,
// each priority's own switch (a deviation from its rank is kept as an
// override, a switch set back to what its rank gives keeps none), and
// whether sessions serving no priority of yours ring.
import { useMemo, useState } from "react";
import Link from "next/link";
import { priorityHref } from "../../lib/priorities";
import { Target } from "lucide-react";
import { Switch } from "../ui/switch";
import { SettingsOptionGroup, SettingsRow, SettingsSection } from "./ui";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { makeCollectionSig } from "../../store/wakeSig";
import type { PriorityRankEntry } from "../../store/priorityOrder";
import { DEFAULT_PRIORITY_FOCUS, PRIORITY_FOCUS_TOPS, priorityRings, type PriorityFocus } from "@codecast/shared/contracts/priorityFocus";

const NO_ENTRIES: Record<string, PriorityRankEntry> = {};
const ranksSig = makeCollectionSig<PriorityRankEntry>((e) => `${e.workspace}|${e.rank}|${e.title}`);
/** Rows a list shows before "Show all". */
const FOLDED = 10;

export function PriorityFocusSettings() {
  const s = useTrackedStore([
    (st) => st.currentUser?.priority_focus,
    (st) => ranksSig((st.priorityRanks ?? NO_ENTRIES) as Record<string, PriorityRankEntry>),
    (st) => st.teams,
    (st) => st.currentUser?._id,
  ]);
  const setFocus = useInboxStore((st) => st.setPriorityFocus);
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  const focus: PriorityFocus = { ...DEFAULT_PRIORITY_FOCUS, ...((s.currentUser as any)?.priority_focus ?? {}) };
  const entries = (s.priorityRanks ?? NO_ENTRIES) as Record<string, PriorityRankEntry>;
  const viewerId = s.currentUser?._id ? String(s.currentUser._id) : null;

  // Each workspace's list in rank order, the active team's names from `teams`.
  const lists = useMemo(() => {
    const byWs = new Map<string, PriorityRankEntry[]>();
    for (const e of Object.values(entries)) byWs.set(e.workspace, [...(byWs.get(e.workspace) ?? []), e]);
    const nameOf = (ws: string) => {
      if (ws === `user:${viewerId}`) return "Personal";
      const teamId = ws.startsWith("team:") ? ws.slice(5) : null;
      return (s.teams ?? []).find((t: any) => t?._id === teamId)?.name ?? "Workspace";
    };
    return [...byWs.entries()]
      .map(([ws, rows]) => ({ ws, name: nameOf(ws), rows: rows.sort((a, b) => a.rank - b.rank) }))
      .sort((a, b) => (a.name === "Personal" ? 1 : b.name === "Personal" ? -1 : a.name.localeCompare(b.name)));
  }, [entries, s.teams, viewerId]);

  return (
    <SettingsSection
      title="Only my top priorities"
      icon={Target}
      description={focus.on ? "Other sessions land in the bell without a buzz." : "Every session can buzz you."}
      actions={<Switch checked={focus.on} onCheckedChange={(on) => setFocus({ on })} aria-label="Only my top priorities" />}
    >
      {focus.on && (
        <>
          <SettingsRow label="Top">
            <SettingsOptionGroup
              label="How many of each list ring"
              variant="pill"
              value={String(focus.top)}
              onChange={(v) => setFocus({ top: Number(v) })}
              options={PRIORITY_FOCUS_TOPS.map((n) => ({ value: String(n), label: String(n) }))}
            />
          </SettingsRow>
          {lists.map(({ ws, name, rows }) => {
            const shown = unfolded[ws] ? rows : rows.slice(0, Math.max(FOLDED, focus.top));
            return (
              <div key={ws} data-testid="focus-list">
                {lists.length > 1 && <div className="px-4 pt-3 pb-1 text-xs font-medium uppercase tracking-wide text-sol-text-dim">{name}</div>}
                {shown.map((p) => {
                  const rings = priorityRings(focus, [p._id], p.rank);
                  return (
                    <SettingsRow
                      key={p._id}
                      className={p.rank === focus.top + 1 ? "border-t-2 border-dashed border-sol-border" : undefined}
                      label={
                        <Link href={priorityHref(p.short_id)} className="flex min-w-0 items-baseline gap-2 hover:underline">
                          <span className="w-5 shrink-0 text-right font-mono text-xs text-sol-text-dim">{p.rank}</span>
                          <span className={rings ? "truncate" : "truncate text-sol-text-muted"}>{p.title}</span>
                        </Link>
                      }
                    >
                      <Switch
                        checked={rings}
                        onCheckedChange={(on) => setFocus({ priority: p._id, rings: on })}
                        aria-label={`Notify for ${p.title}`}
                      />
                    </SettingsRow>
                  );
                })}
                {rows.length > shown.length && (
                  <button
                    type="button"
                    className="w-full px-4 py-2 text-left text-xs text-sol-text-muted hover:text-sol-text"
                    onClick={() => setUnfolded((u) => ({ ...u, [ws]: true }))}
                  >
                    Show all {rows.length}
                  </button>
                )}
              </div>
            );
          })}
          <SettingsRow label="Sessions with no priority" description="Not yet filed, leads, triggers">
            <Switch
              checked={!!focus.unfiled}
              onCheckedChange={(unfiled) => setFocus({ unfiled })}
              aria-label="Sessions with no priority"
            />
          </SettingsRow>
        </>
      )}
    </SettingsSection>
  );
}
