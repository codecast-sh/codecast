"use client";

import { useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { StaffSeatTeamRow } from "@codecast/convex/convex/teamBilling";
import { Users } from "lucide-react";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useT } from "../../hooks/useI18n";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SwitchReview, type SwitchLedger } from "../consequential/ConsequentialSwitch";

const STARTER_FREE_CAPACITY = 3;
const MAX_FREE_CAPACITY = 100;
const PRESET_LIMITS = ["10", "25", "50", "100"] as const;

function seatOverrideLedger(team: StaffSeatTeamRow, target: number): SwitchLedger {
  const used = team.members + team.pending;
  const title = target > team.free_capacity ? "Raise free seats" : target < team.free_capacity ? "Lower free seats" : "Set free seats";
  return {
    name: title,
    subject: team.name,
    shift: [`${team.free_capacity} free`, `${target} free`],
    figures: [
      { value: String(target), label: "free seats" },
      { value: String(team.members), label: team.members === 1 ? "member now" : "members now" },
      { value: String(Math.max(0, target - used)), label: "open after" },
    ],
    rows: [
      { k: "Team ID", v: team._id },
      { k: "Current plan", v: team.plan === "pro" ? "Pro" : "Starter" },
      { k: "Pending invites", v: String(team.pending) },
      { k: "Undo", v: "Reset to Starter (3) here anytime", tone: "ok" },
    ],
    pick: { k: "Free seat limit", options: PRESET_LIMITS, value: String(target) },
    confirm: `Set ${target} free seats`,
    keep: "Cancel",
  };
}

export type AdminTab = "logs" | "seats" | "backfills";

export function AdminTabs({ tab, onTab }: { tab: AdminTab; onTab: (t: AdminTab) => void }) {
  const t = useT();
  const cls = (active: boolean) =>
    `rounded px-2.5 py-1 transition-colors ${active ? "bg-sol-bg-highlight text-sol-text font-medium" : "text-sol-text-muted hover:text-sol-text"}`;
  return (
    <div className="flex items-center gap-1 rounded-md border border-sol-border bg-sol-bg-alt p-0.5 text-xs">
      <button type="button" onClick={() => onTab("logs")} className={cls(tab === "logs")}>{t("Daemon logs")}</button>
      <button type="button" onClick={() => onTab("seats")} className={cls(tab === "seats")}>{t("Team seats")}</button>
      <button type="button" onClick={() => onTab("backfills")} className={cls(tab === "backfills")}>{t("Backfills")}</button>
    </div>
  );
}

export function TeamSeatsPanel() {
  const t = useT();
  const [search, setSearch] = useState("");
  const [draftLimits, setDraftLimits] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<{ team: StaffSeatTeamRow; limit: number } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const result = useQueryNoThrow(api.teamBilling.staffSearchTeamsForSeats, { query: search });
  const setFreeCapacity = useMutation(api.teamBilling.setFreeCapacity);

  const teams = result.data?.teams ?? [];

  const draftFor = (team: StaffSeatTeamRow): string => {
    if (draftLimits[team._id] !== undefined) return draftLimits[team._id];
    return String(Math.min(MAX_FREE_CAPACITY, Math.max(25, team.free_capacity)));
  };

  const applyLimit = async (team: StaffSeatTeamRow, next: number | null) => {
    setBusyId(team._id);
    setNotice(null);
    try {
      const res = await setFreeCapacity({ team_id: team._id as Id<"teams">, free_capacity: next });
      setNotice({
        kind: "ok",
        text: next === null
          ? t("{team} reset to Starter ({limit} free seats).", { team: res.team_name, limit: res.free_capacity_after })
          : t("{team} now allows up to {limit} free seats.", { team: res.team_name, limit: res.free_capacity_after }),
      });
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : t("Could not update the team seat limit."),
      });
    } finally {
      setBusyId(null);
    }
  };

  const openConfirm = (team: StaffSeatTeamRow) => {
    const parsed = Number(draftFor(team).trim());
    if (!Number.isInteger(parsed) || parsed <= STARTER_FREE_CAPACITY || parsed > MAX_FREE_CAPACITY) {
      setNotice({
        kind: "error",
        text: t("Enter a whole number between {min} and {max}.", {
          min: STARTER_FREE_CAPACITY + 1,
          max: MAX_FREE_CAPACITY,
        }),
      });
      return;
    }
    setNotice(null);
    setPending({ team, limit: parsed });
  };

  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-4 text-sol-text">
      <div className="mb-4 flex items-center gap-2">
        <Users className="h-4 w-4 text-sol-text-muted" />
        <h2 className="text-sm font-medium text-sol-text">{t("Team seat limits")}</h2>
      </div>

      <div className="mb-4">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("Search teams by name…")}
          aria-label={t("Search teams by name")}
          autoFocus
        />
      </div>

      {notice && (
        <p
          role="status"
          className={`mb-4 rounded-md border px-3 py-2 text-sm ${
            notice.kind === "ok"
              ? "border-sol-green/30 bg-sol-green/10 text-sol-green"
              : "border-sol-red/30 bg-sol-red/10 text-sol-red"
          }`}
        >
          {notice.text}
        </p>
      )}

      {result.error && (
        <p role="alert" className="mb-4 rounded-md border border-sol-red/30 bg-sol-red/10 px-3 py-2 text-sm text-sol-red">
          {t("Could not load teams.")}
        </p>
      )}

      {!search.trim() ? (
        <p className="text-sm text-sol-text-muted">
          {t("Type a team name to find it by ID and raise or reset its Starter free seat limit (up to {max}).", {
            max: MAX_FREE_CAPACITY,
          })}
        </p>
      ) : result.data === undefined ? (
        <p className="text-sm text-sol-text-muted">{t("Searching…")}</p>
      ) : teams.length === 0 ? (
        <p className="text-sm text-sol-text-muted">{t("No active teams match that name.")}</p>
      ) : (
        <div className="space-y-2.5">
          {teams.map((team) => {
            const busy = busyId === team._id;
            const used = team.members + team.pending;
            return (
              <div
                key={team._id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-sol-border bg-sol-bg-alt/40 px-4 py-3"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium text-sol-text">{team.name}</span>
                    {team.has_override && (
                      <span className="rounded bg-sol-cyan/15 px-1.5 py-0.5 text-xs font-medium text-sol-cyan">
                        {t("Override")}
                      </span>
                    )}
                    {team.plan === "pro" && (
                      <span className="rounded bg-sol-green/15 px-1.5 py-0.5 text-xs font-medium text-sol-green">
                        {t("Pro")}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-sol-text-muted tabular-nums">
                    <span className="font-mono text-sol-text-dim">{team._id}</span>
                    <span>·</span>
                    <span>
                      {t("{members} members, {pending} pending ({used} of {limit} free)", {
                        members: team.members,
                        pending: team.pending,
                        used,
                        limit: team.free_capacity,
                      })}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={STARTER_FREE_CAPACITY + 1}
                    max={MAX_FREE_CAPACITY}
                    step={1}
                    value={draftFor(team)}
                    onChange={(e) => setDraftLimits((prev) => ({ ...prev, [team._id]: e.target.value }))}
                    aria-label={t("Free seat limit for {team}", { team: team.name })}
                    className="h-8 w-20 tabular-nums"
                    disabled={busy}
                  />
                  <Button size="xs" onClick={() => openConfirm(team)} disabled={busy}>
                    {t("Set limit")}
                  </Button>
                  {team.has_override && (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void applyLimit(team, null)}
                      disabled={busy}
                    >
                      {t("Reset")}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {pending && (
        <SwitchReview
          ledger={seatOverrideLedger(pending.team, pending.limit)}
          onClose={() => setPending(null)}
          onPick={(option) => {
            const picked = Number(option);
            if (Number.isInteger(picked)) {
              setPending((cur) => (cur ? { ...cur, limit: picked } : null));
              setDraftLimits((prev) => ({ ...prev, [pending.team._id]: String(picked) }));
            }
          }}
          onConfirm={() => {
            const { team, limit } = pending;
            setPending(null);
            void applyLimit(team, limit);
          }}
        />
      )}
    </div>
  );
}
