"use client";

// Workspace starts, Modern's Experimental switch (lib/sessionStarts). Two
// places draw them. The rail: one button per workspace under New session,
// which opens the composer already set to that workspace's folder, machine,
// agent, model and effort. The composer: a row that switches workspace in
// place, follows the workspace the prompt names until the person picks one
// themselves, and pins what is set now as that workspace's start.

import { useCallback, useMemo, useRef, useState } from "react";
import { Pin, Sparkles } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { agentDisplayName, deviceDisplayName } from "@codecast/shared/contracts";
import { useInboxStore, isConvexId } from "../../store/inboxStore";
import { useIsModernExperimental } from "../../hooks/useVisualStyle";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useRecentProjectsFeed } from "../../hooks/useRecentProjectsFeed";
import { repoName } from "../../lib/machinePicker";
import type { SessionMachine } from "../../lib/sessionMachines";
import {
  guessStart, sameStart, stampStubStart, startComposeContext, startFromRow, stubStart, teamOfProject, workspaceStartOptions,
  type StartOption, type WorkspaceStart,
} from "../../lib/sessionStarts";
import { TeamCrest } from "../team/TeamCrest";
import { Button } from "../ui/button";

const RING = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sol-cyan";

type Team = { _id: unknown; name?: string; icon?: string; icon_color?: string };

/** Each workspace's start, with its team row for the crest. */
function useStartOptions(): Array<StartOption & { team?: Team }> {
  const src = useInboxStore(useShallow((s) => ({
    teams: s.teams as Team[],
    recentProjects: s.recentProjects,
    machineRoster: s.machineRoster,
    saved: s.clientState.ui?.workspace_starts,
  })));
  return useMemo(
    () => workspaceStartOptions({ teams: src.teams, recentProjects: src.recentProjects, machineRoster: src.machineRoster, clientState: { ui: { workspace_starts: src.saved } } })
      .map((o) => ({ ...o, team: src.teams?.find((t) => String(t._id) === o.teamId) })),
    [src.teams, src.recentProjects, src.machineRoster, src.saved],
  );
}

/** A start in a line: folder, machine, agent, model, effort. */
function useStartSummary(): (start: WorkspaceStart) => string {
  const roster = useInboxStore((s) => s.machineRoster) as SessionMachine[];
  return useCallback((start: WorkspaceStart) => {
    const machine = start.device ? roster.find((d) => d.device_id === start.device) : undefined;
    return [
      start.project && repoName(start.project),
      machine && deviceDisplayName(machine),
      start.agent && agentDisplayName(start.agent),
      start.model?.replace(/^claude-/, ""),
      start.effort,
    ].filter(Boolean).join(" · ");
  }, [roster]);
}

/** The rail draws starts from the recent folders, so it feeds them: without
 *  this a window that has not opened a composer yet has none to draw. */
function RecentProjectsFeed() {
  useRecentProjectsFeed();
  return null;
}

/** The rail's starts: one press opens the composer on that workspace. */
export function RailWorkspaceStarts() {
  const on = useIsModernExperimental();
  const options = useStartOptions();
  const summary = useStartSummary();
  const openCompose = useInboxStore((s) => s.openCompose);
  if (!on) return null;
  if (options.length === 0) return <RecentProjectsFeed />;
  return (
    <div data-rail-starts="" className={`mt-1.5 grid gap-1.5 ${options.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
      <RecentProjectsFeed />
      {options.map((o) => (
        <button
          key={o.teamId}
          type="button"
          data-start={o.teamId}
          aria-label={`New session in ${o.name}`}
          title={summary(o.start)}
          onClick={() => openCompose(undefined, startComposeContext(o.start))}
          className={`flex h-7 min-w-0 items-center gap-1.5 rounded-control border border-sol-border/70 bg-sol-card px-1.5 text-xs font-medium text-sol-text transition-colors duration-press hover:border-sol-cyan/60 hover:text-sol-cyan ${RING}`}
        >
          <TeamCrest icon={o.team?.icon} color={o.team?.icon_color} size="sm" className="h-4 w-4 rounded" />
          <span className="min-w-0 truncate">{o.name}</span>
        </button>
      ))}
    </div>
  );
}

/** The composer's start row. Drawn only over a stub that has not been sent:
 *  a created session changes folder through the project picker's own
 *  reconfigure. */
export function ComposeStartRow({ conversationId, className }: { conversationId: string; className?: string }) {
  const on = useIsModernExperimental();
  const options = useStartOptions();
  const summary = useStartSummary();
  const row = useInboxStore(useShallow((s) => {
    const sess = s.sessions[s.resolveLiveSessionId(conversationId)];
    if (!sess) return undefined;
    return {
      _id: sess._id as string, project_path: sess.project_path, target_device_id: sess.target_device_id,
      agent_type: sess.agent_type, model: sess.model, effort: sess.effort, picked: stubStart(sess)._start_picked === true,
    };
  }));
  const recentProjects = useInboxStore((s) => s.recentProjects);
  const globalDefault = useInboxStore(useShallow((s) => ({
    project: s.clientState.ui?.default_project ?? undefined,
    device: s.clientState.ui?.default_device ?? undefined,
    agent: s.clientState.ui?.default_agent ?? undefined,
  })));
  const stubId = row?._id ?? conversationId;
  const activeTeam = teamOfProject(recentProjects, row?.project_path);
  const active = options.find((o) => o.teamId === activeTeam);
  const current = startFromRow(row);

  // Which workspace the row was moved to by the prompt, and whether the
  // person has since chosen for themselves (a start by name, a chip here, or
  // a folder in the project picker), after which the prompt is not followed.
  const [guessed, setGuessed] = useState<string | null>(null);
  const handRef = useRef(false);
  const guessProjectRef = useRef<string | null>(null);
  const firstProjectRef = useRef(row?.project_path);

  const apply = useCallback((o: StartOption, how: "hand" | "guess") => {
    const st = useInboxStore.getState();
    const cur = st.sessions[st.resolveLiveSessionId(conversationId)];
    if (!cur) return;
    const id = cur._id as string;
    if (how === "guess") guessProjectRef.current = o.start.project ?? null;
    if (o.start.project && o.start.project !== cur.project_path) st.updateSessionProject(id, o.start.project);
    if (o.start.agent && o.start.agent !== cur.agent_type) st.setConversationAgent(id, o.start.agent);
    // A saved start names its model and effort, "the agent's own" included.
    if (o.saved) st.setConversationModel(id, { model: o.start.model ?? null, effort: o.start.effort ?? null });
    stampStubStart(st, id, { deviceId: o.start.device, ...(how === "hand" ? { picked: true } : {}) });
    if (how === "hand") handRef.current = true;
    setGuessed(how === "guess" ? o.teamId : null);
  }, [conversationId]);

  const guessId = useInboxStore((s) => (on ? guessStart(s.drafts[stubId]?.draft_message, options) : null));
  useWatchEffect(() => {
    if (!guessId || handRef.current || row?.picked || guessId === activeTeam) return;
    const o = options.find((x) => x.teamId === guessId);
    if (o) apply(o, "guess");
  }, [guessId]);
  // A folder the person picked themselves: neither the one the composer
  // opened on nor one the prompt chose.
  useWatchEffect(() => {
    const p = row?.project_path;
    if (!p || p === firstProjectRef.current || p === guessProjectRef.current) return;
    handRef.current = true;
    setGuessed(null);
  }, [row?.project_path]);

  if (!on || !row || isConvexId(row._id) || options.length === 0) return null;

  // The pin: this workspace's start, or with no workspace the account's own
  // new-session defaults (settings, Agents).
  const isDefault = active
    ? active.saved && sameStart(active.start, current)
    : !!current.project && sameStart({ project: globalDefault.project, device: globalDefault.device, agent: globalDefault.agent }, { project: current.project, device: current.device, agent: current.agent });
  const togglePin = () => {
    const st = useInboxStore.getState();
    if (active) {
      const next = { ...(st.clientState.ui?.workspace_starts ?? {}) };
      if (isDefault) delete next[active.teamId];
      else next[active.teamId] = current;
      st.updateClientUI({ workspace_starts: next });
    } else if (isDefault) {
      st.updateClientUI({ default_project: null, default_device: null, default_agent: null });
    } else {
      st.updateClientUI({ default_project: current.project ?? null, default_device: current.device ?? null, default_agent: current.agent ?? null });
    }
  };

  return (
    <div data-compose-starts="" className={`flex w-full items-center gap-1.5 ${className ?? ""}`}>
      <div role="radiogroup" aria-label="Workspace" className="flex min-w-0 flex-wrap items-center gap-1.5">
        {options.map((o) => {
          const selected = o.teamId === activeTeam;
          return (
            <button
              key={o.teamId}
              type="button"
              role="radio"
              aria-checked={selected}
              data-start={o.teamId}
              title={summary(o.start)}
              onClick={() => apply(o, "hand")}
              className={`flex h-7 min-w-0 items-center gap-1.5 rounded-control border px-2 text-xs font-medium transition-colors duration-press ${RING} ${
                selected
                  ? "border-sol-cyan bg-sol-cyan/10 text-sol-text"
                  : "border-sol-border/70 bg-sol-card text-sol-text-muted hover:border-sol-cyan/60 hover:text-sol-text"
              }`}
            >
              <TeamCrest icon={o.team?.icon} color={o.team?.icon_color} size="sm" className="h-4 w-4 rounded" />
              <span className="min-w-0 truncate">{o.name}</span>
              {selected && guessed === o.teamId && (
                <span data-start-guessed="" title="Matched from your prompt" aria-label="Matched from your prompt" className="inline-flex">
                  <Sparkles aria-hidden className="size-3 text-sol-yellow" />
                </span>
              )}
            </button>
          );
        })}
      </div>
      <Button
        type="button"
        variant={isDefault ? "secondary" : "ghost"}
        size="xs"
        aria-pressed={isDefault}
        data-start-pin=""
        disabled={!current.project}
        title={summary(current)}
        onClick={togglePin}
        className="ml-auto shrink-0"
      >
        <Pin aria-hidden className={isDefault ? "fill-current" : undefined} />
        {isDefault ? (active ? `${active.name} default` : "Default") : "Make default"}
      </Button>
    </div>
  );
}
