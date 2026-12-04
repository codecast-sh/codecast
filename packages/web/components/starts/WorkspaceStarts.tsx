"use client";

// Workspace starts, part of Modern (lib/sessionStarts). Two places draw
// them. The rail: one button per workspace under New session,
// which opens the composer already set to that workspace's folder, machine,
// agent, model and effort. The composer: a row that switches workspace in
// place, follows the workspace the prompt names until the person picks one
// themselves, and pins what is set now as that workspace's start.

import { useCallback, useMemo, useRef } from "react";
import { Pin, Sparkles } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { agentDisplayName, deviceDisplayName } from "@codecast/shared/contracts";
import { useInboxStore } from "../../store/inboxStore";
import { useIsModernExperimental, useIsModernStyle } from "../../hooks/useVisualStyle";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useRecentProjectsOnce } from "../../hooks/useRecentProjectsFeed";
import { repoName } from "../../lib/machinePicker";
import type { SessionMachine } from "../../lib/sessionMachines";
import {
  guessStart, sameStart, startComposeContext, unsentStub, startFromRow, startsRosterSig, stubStart, teamOfProject, workspaceStartOptions,
  type StartOption, type WorkspaceStart,
} from "../../lib/sessionStarts";
import { TeamCrest } from "../team/TeamCrest";
import { Button } from "../ui/button";

const RING = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sol-cyan";

type Team = { _id: unknown; name?: string; icon?: string; icon_color?: string };

/** Each workspace's start, with its team row for the crest. The roster is
 *  read through its signature, so a machine's heartbeat redraws nothing. */
function useStartOptions(): Array<StartOption & { team?: Team }> {
  const src = useInboxStore(useShallow((s) => ({
    teams: s.teams as Team[],
    recentProjects: s.recentProjects,
    roster: startsRosterSig(s.machineRoster),
    saved: s.clientState.ui?.workspace_starts,
  })));
  return useMemo(
    () => workspaceStartOptions({ teams: src.teams, recentProjects: src.recentProjects, machineRoster: useInboxStore.getState().machineRoster, clientState: { ui: { workspace_starts: src.saved } } })
      .map((o) => ({ ...o, team: src.teams?.find((t) => String(t._id) === o.teamId) })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- src.roster stands in for the churny roster
    [src.teams, src.recentProjects, src.roster, src.saved],
  );
}

/** A start in a line: folder, machine, agent, model, effort. */
function useStartSummary(): (start: WorkspaceStart) => string {
  const roster = useInboxStore((s) => startsRosterSig(s.machineRoster));
  return useCallback((start: WorkspaceStart) => {
    const machines = useInboxStore.getState().machineRoster as SessionMachine[];
    const machine = start.device ? machines.find((d) => d.device_id === start.device) : undefined;
    return [
      start.project && repoName(start.project),
      machine && deviceDisplayName(machine),
      start.agent && agentDisplayName(start.agent),
      start.model?.replace(/^claude-/, ""),
      start.effort,
    ].filter(Boolean).join(" · ");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new callback when a machine's name or folders change
  }, [roster]);
}

/** The rail's starts: one press opens the composer on that workspace.
 *  Outside Modern it subscribes to nothing. */
export function RailWorkspaceStarts() {
  return useIsModernStyle() ? <RailStarts /> : null;
}

function RailStarts() {
  const options = useStartOptions();
  const summary = useStartSummary();
  const openCompose = useInboxStore((s) => s.openCompose);
  // The rail draws starts from the recent folders, and a window that has not
  // opened a composer yet may hold none: it reads them once, never as a
  // subscription (the rail is up for as long as the window is), and not at
  // all for a person with no team, who has no start to draw.
  const hasTeams = useInboxStore((s) => (s.teams?.length ?? 0) > 0);
  useRecentProjectsOnce(hasTeams);
  if (options.length === 0) return null;
  return (
    <div data-rail-starts="" className={`mt-1.5 grid gap-1.5 ${options.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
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

/** The composer's start row, behind Modern's Experimental switch: the
 *  composer's own pickers already choose the folder and machine, so the row
 *  is a second way to the same choice. Drawn only over a stub that has not been sent:
 *  a created session changes folder through the project picker's own
 *  reconfigure. */
export function ComposeStartRow(props: { conversationId: string; className?: string }) {
  const on = useIsModernExperimental();
  // Nothing here may touch a session once its first send has gone out
  // (unsentStub): the row leaves with the send.
  const stub = useInboxStore((s) => !!unsentStub(s, props.conversationId));
  return on && stub ? <StartRow {...props} /> : null;
}

function StartRow({ conversationId, className }: { conversationId: string; className?: string }) {
  const options = useStartOptions();
  const summary = useStartSummary();
  const row = useInboxStore(useShallow((s) => {
    const sess = s.sessions[s.resolveLiveSessionId(conversationId)];
    if (!sess) return undefined;
    const stamp = stubStart(sess);
    return {
      _id: sess._id as string, project_path: sess.project_path, target_device_id: sess.target_device_id,
      agent_type: sess.agent_type, model: sess.model, effort: sess.effort,
      picked: stamp._start_picked === true, guess: stamp._start_guess,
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

  // A chip: the person chose this workspace's start, all of it.
  const pick = useCallback((o: StartOption) => {
    const st = useInboxStore.getState();
    const cur = unsentStub(st, conversationId);
    if (!cur) return;
    const id = cur._id as string;
    if (o.start.project && o.start.project !== cur.project_path) st.updateSessionProject(id, o.start.project);
    if (o.start.agent && o.start.agent !== cur.agent_type) st.setConversationAgent(id, o.start.agent);
    // A saved start names its model and effort, "the agent's own" included.
    if (o.saved) st.setConversationModel(id, { model: o.start.model ?? null, effort: o.start.effort ?? null });
    // The start's machine is a pick made on purpose; a start that names none
    // clears an earlier start's and hands the machine back to the defaults.
    st.setSessionTargetDevice(id, o.start.device ?? null, { picked: true });
    st.stampStubStart(id, { applied: true, picked: true });
  }, [conversationId]);

  // The prompt names one workspace: the stub moves to its folder, and back
  // once the prompt names none, until the person chooses for themselves. The
  // fact that they chose is on the stub (_start_picked), so it holds through
  // a redraw and a reopened composer. The prompt's own words first; with
  // none, the app the screenshot was framed over (the desktop shell's
  // screenshot shortcut).
  const guessId = useInboxStore((s) => guessStart(s.drafts[stubId]?.draft_message, options) ?? guessStart(stubStart(s.sessions[stubId])._start_hint, options));
  useWatchEffect(() => {
    const st = useInboxStore.getState();
    const cur = unsentStub(st, conversationId);
    if (!cur) return;
    const id = cur._id as string;
    const stamp = stubStart(cur);
    if (stamp._start_picked) return;
    // Where a guess left it, and the person has not moved it since.
    const onGuess = !!stamp._start_guess && stamp._start_guess === cur.project_path;
    if (!guessId) {
      const back = onGuess ? stamp._start_from : undefined;
      if (!back || back === cur.project_path) return;
      st.stampStubStart(id, { guess: back, from: null });
      st.updateSessionProject(id, back);
      return;
    }
    const project = guessId === activeTeam ? undefined : options.find((x) => x.teamId === guessId)?.start.project;
    if (!project) return;
    // Stamped before the move, so the move is not read as the person's own.
    // A guess moves the folder and nothing else: the machine, agent, model
    // and effort stay as the person has them, and the machine follows the
    // folder as it does for any folder change.
    st.stampStubStart(id, { guess: project, from: (onGuess ? stamp._start_from : undefined) ?? cur.project_path ?? null });
    st.updateSessionProject(id, project);
  }, [guessId]);
  // A folder change that is not the guess's is the person's own (the project
  // picker): from then on the prompt is not followed.
  const lastProjectRef = useRef(row?.project_path);
  useWatchEffect(() => {
    const p = row?.project_path;
    if (p === lastProjectRef.current) return;
    lastProjectRef.current = p;
    if (!p || row?.picked || p === row?.guess) return;
    useInboxStore.getState().stampStubStart(stubId, { picked: true });
  }, [row?.project_path]);
  // The prompt names this workspace, it put the stub here, and the person has left it.
  const guessed = !!guessId && guessId === activeTeam && !row?.picked && !!row?.guess && row.guess === row.project_path ? activeTeam : null;

  if (!row || options.length === 0) return null;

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
              onClick={() => pick(o)}
              className={`flex h-7 min-w-0 items-center gap-1.5 rounded-control border px-2 text-xs font-medium transition-colors duration-press ${RING} ${
                selected
                  ? "border-sol-cyan bg-sol-cyan/10 text-sol-text"
                  : "border-sol-border/70 bg-sol-card text-sol-text-muted hover:border-sol-cyan/60 hover:text-sol-text"
              }`}
            >
              <TeamCrest icon={o.team?.icon} color={o.team?.icon_color} size="sm" className="h-4 w-4 rounded" />
              <span className="min-w-0 truncate">{o.name}</span>
              {selected && guessed === o.teamId && (
                <span data-start-guessed="" title="Matched from your prompt or screenshot" aria-label="Matched from your prompt or screenshot" className="inline-flex">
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
