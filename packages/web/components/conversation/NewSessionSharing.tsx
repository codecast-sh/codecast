"use client";

// Who sees a new session, picked before it starts: one menu in the composer
// foot, beside where it runs. Its four rows are one ladder: Hidden, Summary
// and Full are what the team sees of a session that stays yours (the share
// popover's levels), and Team session hands it to the team, which then reads
// it whole and answers it from everyone's inbox (team sessions spec).
//
// The folder decides the team and where the menu opens
// (sessionVisibilityPreview.creationTeam, the resolve createSession runs):
// Hidden where the folder keeps it private, else the member's own level for
// the team, and none of the three for an activity-only level. Team session is
// offered only where that team has Team sessions on. A pick is local to the
// not-yet-started session (setStubVisibility, setStubTeam) until the first
// send folds it into the create (createSessionFromStub). No team to see it,
// no menu.
import { BarChart2, ChevronDown, Users, type LucideIcon } from "lucide-react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { isConvexId, useInboxStore } from "../../store/inboxStore";
import { isTemporaryStub } from "../../store/temporarySlice";
import { useT } from "../../hooks/useI18n";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { TEAM_SHARE_MODE_LABEL, type TeamShareMode } from "../../lib/teamFeedRows";
import { TEAM_SHARE_MODES } from "../../lib/teamShareModes";
import { FOOT_PICK } from "../ModelEffortPicker";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";

const api = _api as any;

type SharingPick = TeamShareMode | "team";

// A row draws the share popover's own glyph (a stroke path) or a lucide icon.
type Glyph = { path: string } | { Icon: LucideIcon };
type Row = { key: SharingPick; glyph: Glyph; label: string; hint: string; tone: string };

const LEVEL_HINT: Record<TeamShareMode, string> = { private: "only you", summary: "title and summary", full: "whole conversation" };

// The levels are the share popover's (TEAM_SHARE_MODES: name, glyph, colour),
// so the two cannot drift; Team session is the one row of this menu's own.
const ROWS: Row[] = [
  ...TEAM_SHARE_MODES.map((m) => ({ key: m.value, glyph: { path: m.icon }, label: m.label, hint: LEVEL_HINT[m.value], tone: m.tone ?? "" })),
  { key: "team", glyph: { Icon: Users }, label: "Team session", hint: "in everyone's inbox", tone: "text-sol-violet" },
];

function RowGlyph({ glyph, className }: { glyph: Glyph; className: string }) {
  if ("Icon" in glyph) return <glyph.Icon className={className} />;
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d={glyph.path} />
    </svg>
  );
}

export function NewSessionSharing({ conversationId }: { conversationId: string }) {
  const t = useT();
  const sig = useInboxStore((st) => {
    const row: any = (st.sessions as any)[conversationId] ?? (st.conversations as any)?.[conversationId];
    return [row?._visibility ?? "", row?._team === "team" ? "1" : "", row?.git_root || row?.project_path || "", row?._start?.priority ?? "", isTemporaryStub(row) ? "1" : ""].join("\u0001");
  });
  const [picked, team, path, priority, temporary] = sig.split("\u0001");
  // A Start names its priority: a folder no rule names goes to the priority's
  // team, so the menu names that team (the same args as StartLinkNotice's).
  const destination = useQueryNoThrow(api.sessionVisibilityPreview.creationTeam, priority ? { path: path || undefined, priority } : { path: path || undefined }).data;
  if (isConvexId(conversationId) || !destination) return null;
  // A temporary session is private (nobody else sees it), whatever was picked: the menu says so and takes no pick while the switch is on.
  if (temporary) {
    const only = TEAM_SHARE_MODES.find((m) => m.value === "private");
    return (
      <button type="button" disabled data-new-session-sharing="private" data-temporary-override className={`${FOOT_PICK} cursor-default opacity-70`} title={t("A temporary session is only yours")}>
        {only && <RowGlyph glyph={{ path: only.icon }} className={`w-3.5 h-3.5 shrink-0 ${only.tone ?? ""}`} />}
        {TEAM_SHARE_MODE_LABEL.private}
      </button>
    );
  }

  const level = destination.visibility === "hidden" ? "private" : destination.visibility;
  const current: SharingPick | undefined = team ? "team" : ((picked || (level === "activity" ? undefined : level)) as TeamShareMode | undefined);
  // A Team pick made in a folder that no longer offers it stays on the menu,
  // so the pick is visible and can be taken back.
  const rows = ROWS.filter((r) => r.key !== "team" || destination.team_sessions || current === "team");
  const now = rows.find((r) => r.key === current);
  // An activity-only level is none of the rows.
  const glyph: Glyph = now?.glyph ?? { Icon: BarChart2 };
  const name: string = destination.team_name;
  const words = current === "team" ? `Everyone on ${name}`
    : current === "private" ? TEAM_SHARE_MODE_LABEL.private
    : `${name} · ${now?.label ?? "Activity only"}`;

  const pick = (key: SharingPick) => {
    const st = useInboxStore.getState();
    if (key === "team") return st.setStubTeam(conversationId, "team");
    if (team) st.setStubTeam(conversationId, "mine");
    st.setStubVisibility(conversationId, key);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-new-session-sharing={current ?? "activity"} className={FOOT_PICK} title={`What ${name} sees of this session`}>
          <RowGlyph glyph={glyph} className={`w-3.5 h-3.5 shrink-0 ${now?.tone ?? ""}`} />
          {words}
          <ChevronDown className="w-3 h-3 opacity-50" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[15rem]">
        <DropdownMenuLabel className="text-mark uppercase tracking-wider text-sol-text-dim">{name} sees</DropdownMenuLabel>
        {rows.map((r) => {
          const on = r.key === current;
          return (
            <div key={r.key} className="contents">
              {r.key === "team" && <DropdownMenuSeparator />}
              <DropdownMenuItem
                role="menuitemradio"
                aria-checked={on}
                data-share-option={r.key}
                onSelect={() => { if (!on) pick(r.key); }}
                className="flex items-center gap-2 text-xs"
              >
                <span className={`w-3 text-center ${on ? "text-sol-cyan" : "text-transparent"}`}>●</span>
                <RowGlyph glyph={r.glyph} className={`w-3.5 h-3.5 shrink-0 ${on ? r.tone : "text-sol-text-dim"}`} />
                <span className={on ? "text-sol-text font-medium" : ""}>{r.label}</span>
                <span className="ml-auto pl-3 text-meta text-sol-text-dim">{r.hint}</span>
              </DropdownMenuItem>
            </div>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
