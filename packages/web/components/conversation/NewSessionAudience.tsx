"use client";

// Who gets a new session, chosen before it starts: one chip on the line under
// the composer that names the outcome, and a popover with the choice. The
// ladder runs Only me, Summary, Full (the share popover's levels), then Team
// where the team has Team sessions on (the team owns it: in everyone's inbox,
// anyone answers). The New project switch sits beside it, since both decide
// where the session lands. Picks are local to the not-yet-started session
// (setStubAudience, setSessionNewProject) until the first send folds them
// into the create (createSessionFromStub).
//
// The team and the folder's default come from the same resolve createSession
// runs (sessionVisibilityPreview.creationTeam): the default is Only me where
// the folder keeps sessions private, else the member's level for the team.
import { useState } from "react";
import { ChevronDown, Eye, FolderPlus, List, Lock, Users, type LucideIcon } from "lucide-react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { isConvexId, useInboxStore, type StubAudience } from "../../store/inboxStore";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";

const api = _api as any;

type Destination = { team_id: string; team_name: string; team_sessions: boolean; visibility: string } | null | undefined;

// `tone` colors the chip; `picked` fills the chosen step, in the share
// popover's colors for the same levels (lib/teamShareModes).
const STEPS: Record<StubAudience, { label: string; icon: LucideIcon; tone: string; picked: string; says: (team: string) => string }> = {
  private: { label: "Only me", icon: Lock, tone: "", picked: "bg-sol-bg text-sol-text", says: () => "Nobody else sees it." },
  summary: { label: "Summary", icon: List, tone: "text-teal-600 dark:text-teal-300", picked: "bg-teal-500/20 text-teal-600 dark:text-teal-300", says: (t) => `${t} sees the title and a summary.` },
  full: { label: "Full", icon: Eye, tone: "text-emerald-600 dark:text-emerald-300", picked: "bg-emerald-500/20 text-emerald-600 dark:text-emerald-300", says: (t) => `${t} reads the whole session.` },
  team: { label: "Team", icon: Users, tone: "text-sol-violet", picked: "bg-sol-violet/20 text-sol-violet", says: (t) => `${t} owns it: in everyone's inbox, anyone answers.` },
};

/** The folder's default as a ladder step: Hidden is Only me; a member level of
 *  activity has no step, so nothing is marked and the chip names it. */
function defaultStep(destination: Destination): StubAudience | "activity" {
  const v = destination?.visibility;
  if (!destination || !v || v === "hidden" || v === "private") return "private";
  return v === "summary" || v === "full" ? v : "activity";
}

export function NewSessionAudience({ conversationId }: { conversationId: string }) {
  const sig = useInboxStore((st) => {
    const row: any = st.sessions[conversationId];
    return [row?._audience ?? "", row?._newProject ? "1" : "", row?.project_id ? "1" : "", row?.git_root || row?.project_path || "", row?._start?.priority ?? ""].join("\u0001");
  });
  const [picked, newProject, inProject, path, priority] = sig.split("\u0001");
  // A Start names its priority: a folder no rule names goes to the priority's team.
  // Remembered, so a composer reopened on the same folder paints its answer at once.
  const answer = useQueryNoThrow(api.sessionVisibilityPreview.creationTeam, priority ? { path: path || undefined, priority } : { path: path || undefined }, { remember: true });
  const destination = (answer.error ? null : answer.data) as Destination;
  const [open, setOpen] = useState(false);
  // Undefined is the answer still on its way: wait rather than claim Only me.
  if (isConvexId(conversationId) || destination === undefined) return null;
  const canProject = !inProject;
  if (!destination && !canProject) return null;

  const fallback = defaultStep(destination);
  const steps: StubAudience[] = destination ? ["private", "summary", "full", ...(destination.team_sessions ? ["team" as const] : [])] : [];
  const chosen = (picked && steps.includes(picked as StubAudience) ? picked : fallback) as StubAudience | "activity";
  const team = destination?.team_name ?? "";
  const chip = chosen === "activity" ? { label: `${team} · Activity`, icon: List, tone: "" }
    : chosen === "private" ? { label: "Only me", icon: Lock, tone: "" }
    : chosen === "team" ? { label: `${team} team`, icon: Users, tone: STEPS.team.tone }
    : { label: `${team} · ${STEPS[chosen].label}`, icon: STEPS[chosen].icon, tone: STEPS[chosen].tone };
  const store = () => useInboxStore.getState();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-new-session-audience={chosen}
          aria-label="Who gets this session"
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-meta leading-4 transition-colors border-sol-border/40 bg-sol-bg-alt/40 hover:border-sol-border/70 ${chip.tone || "text-sol-text-muted"}`}
        >
          <chip.icon className="w-3 h-3" />
          <span>{chip.label}</span>
          {newProject && <><span className="text-sol-border">·</span><span className="text-sol-cyan">new project</span></>}
          <ChevronDown className="w-3 h-3 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        className="w-80 bg-sol-bg border-sol-border p-3"
        // Radix focuses the first step on open, and a ring on Only me reads
        // as the choice. Focus the panel itself, as the share popover does.
        onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement | null)?.focus(); }}
        tabIndex={-1}
      >
        {destination && (
          <>
            <div className="flex items-baseline justify-between mb-2 text-xs">
              <span className="text-sol-text-dim">Who gets it</span>
              <span className="font-semibold text-sol-text">{team}</span>
            </div>
            <div role="radiogroup" aria-label="Who gets it" className="grid gap-0.5 rounded-lg bg-sol-bg-alt p-0.5" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
              {steps.map((s) => {
                const on = chosen === s;
                const Icon = STEPS[s].icon;
                return (
                  <button
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => store().setStubAudience(conversationId, s)}
                    className={`relative flex flex-col items-center gap-0.5 rounded-md py-1.5 text-meta transition-colors outline-none focus-visible:ring-1 focus-visible:ring-sol-cyan/60 ${
                      on ? `${STEPS[s].picked} shadow-sm shadow-black/20 font-medium` : "text-sol-text-dim hover:text-sol-text hover:bg-sol-bg/60"
                    }`}
                  >
                    {s === fallback && <span data-folder-default className="absolute top-1 right-1.5 w-1 h-1 rounded-full bg-sol-cyan" />}
                    <Icon className="w-3.5 h-3.5" />
                    {STEPS[s].label}
                  </button>
                );
              })}
            </div>
            <p className="mt-2 text-xs text-sol-text-muted">
              {chosen === "activity" ? `${team} sees that you worked on it.` : STEPS[chosen].says(team)}
              {(!picked || picked === fallback) && <span className="text-sol-text-dim"> · folder default</span>}
            </p>
          </>
        )}
        {canProject && (
          <label className={`flex items-center gap-2.5 cursor-pointer text-xs ${destination ? "mt-3 pt-3 border-t border-sol-border/60" : ""}`}>
            <FolderPlus className="w-4 h-4 text-sol-text-dim" />
            <span className="flex-1">
              <span className="block text-sol-text">New project</span>
              <span className="block text-meta text-sol-text-dim">Named after your first message</span>
            </span>
            <Switch checked={!!newProject} onCheckedChange={(on) => store().setSessionNewProject(conversationId, on)} aria-label="New project" />
          </label>
        )}
      </PopoverContent>
    </Popover>
  );
}
