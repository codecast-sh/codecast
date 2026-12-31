import { LogoIcon } from "../Logo";
import { NewSessionShipSwitch } from "../FireAndForget";
import { NewSessionTemporarySwitch } from "../temporary/NewSessionTemporarySwitch";
import { NewSessionNoMemorySwitch } from "../noMemory/NewSessionNoMemorySwitch";
import { ComposeTaskLine } from "../ComposeTaskLine";
import { useComposeTaskSig } from "../../lib/taskCompose";
import { NewSessionSharing } from "./NewSessionSharing";
import { StartLinkNotice } from "../priorities/StartLinkNotice";
import { FolderSyncControl } from "./FolderSyncControl";
import { deviceDisplayName, policyTeamOf } from "@codecast/shared/contracts";
import { onFolderPickRequest } from "../../lib/stubNeedsFolder";
import { usePolicyRefusal } from "../../lib/managedPolicy";
import { useSyncTeamMachines } from "../../hooks/useSyncTeamMachines";
import { myMembership } from "../../lib/teamMachines";
import { AssistantIntro } from "../AssistantIntro";
import { LANE_COPY } from "../simple/lane";
import { useReviewComposer } from "../reviewContext";
import { useRef, useState, useMemo, useCallback, Fragment, type ReactNode } from "react";
import { useNewSessionChords } from "../../hooks/useNewSessionChords";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useT } from "../../hooks/useI18n";
import { isMac } from "../../shortcuts";
import { useDefaultAgentType, useOnlyHostedAgent, usePinnedPickerOptions } from "../../hooks/usePinnedAgents";
import { agentAccent } from "../../lib/agentColors";
import { useNewSessionProjects } from "../../hooks/useNewSessionProjects";
import { useShallow } from "zustand/react/shallow";
import { createPortal } from "react-dom";
import { teamMachines, AGENT_PICKER_OPTIONS, agentTypeChangeRefusal, fromConvexAgentType, isHostedAgentType, cloudAgentLaunch, cloudAgentLaunchKey, cloudAgentProviderForLaunch, cloudAgentProvidersFor, compareMachineChips, modelOptionKey, type CloudAgentLaunch, type CloudAgentProviderSpec, type ConvexAgentType } from "@codecast/shared/contracts";
import { useLiveSessionMeta } from "../../hooks/useLiveSessionMeta";
import { launchDeviceId } from "@codecast/shared/contracts/claudeProfileLook";
import { lacksAgent } from "../../lib/installedAgents";
import { useRosterDevice } from "../DeviceBadge";
import { commitModelChange } from "../../lib/modelSwitchWeb";
import { useCloudAgentStatus } from "../cloudAgents/machine";
import { useCloudAgentConnectedTo } from "../cloudAgents/credentials";
import { lastCloudLaunch } from "../cloudAgents/lanes";
import { StableContextPicker } from "../StableContextCards";
import { ErrorBoundary } from "../ErrorBoundary";
import { ComposeStartRow } from "../starts/WorkspaceStarts";
import { stubStart } from "../../lib/sessionStarts";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { toast } from "sonner";
import { toastWriteError } from "../../lib/dispatchBinding";
import { ComposeRolePicker } from "../ComposeRolePicker";
import type { RoleRecipient } from "../../lib/roleRecipients";
import { AgentTypeIcon } from "../AgentTypeIcon";
import { AgentDefinitionPill, FOOT_PICK, LaunchEffortPill, LaunchModelLabel, LaunchModelPill, ModelEffortRows, useLaunchModel } from "../ModelEffortPicker";
import { useConvex, useConvexAuth } from "convex/react";
import { api as _typedApi } from "@codecast/convex/convex/_generated/api";
import { buildProjectPathOptions, inferHomeDir, resolveCustomPath, displayPath, inferProjectBase, isExplicitPath, type ProjectPathOption } from "../../lib/utils";
import { createProjectFolder, useDirListing, useDirSearch } from "../../lib/fsBrowse";
import { CollabComposer, type TeammateBox } from "../CollabComposer";
import { ComposerAttachButton } from "../chat/ComposerAttachButton";
import { useInboxStore, isConvexId, convBucketMap, type BucketItem, resolveCloudStartFrom } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { withoutUndo } from "../../store/undoStack";
import { getLabelColor } from "../../lib/labelColors";
import { browseProjectOrder, folderTeam, frequentProjectChips } from "../../lib/recentProjectPaths";
import { ChevronDown, Search } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { useHostLoads } from "../../hooks/useHostLoads";
import { MachineChips } from "../MachineChips";
import { SharedWithMark } from "../ProjectPathPicker";
import { ModeSwitch, SessionModeToggles, SessionPlacementMenu, type SessionModeTogglesProps, type SessionPlacement } from "../SessionModeToggles";
import { pathOnMyMachines, projectOfPath, repoName, resolveMachineSelection, initialMachinePick, pickInForce } from "../../lib/machinePicker";
import { commitProjectSwitch } from "../../lib/projectSwitch";
import { cloudHostOf, cloudParkNeeded, cloudToggleAvailable, defaultSessionMachineId, isCloudHost, machineLacksProject, machineSelectionAfterCloudToggle, machineSelectionAfterPick, projectPathOnPick, routeProjectPick, switchReconfigureArgs, machineSwitchDropsClaudeProfile, type SessionMachine } from "../../lib/sessionMachines";
import { useSessionMachines } from "../../hooks/useSessionMachines";
import { useLocalDeviceId } from "../../hooks/useLocalDeviceId";
import type { ConversationData, NewSessionAgentControls, PickerHandle, RecentProject } from "./types";
import { hoverFocus } from "../../shortcuts/focusSource";
import { lookup } from "../../lib/liveEntities";

const api = _typedApi as any;

// The folder glyph is shown on the picker header and on every project chip.
// Factored out so the path data lives once instead of being copy-pasted.
function FolderGlyph({ className = "w-3 h-3" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" />
    </svg>
  );
}

// "Open this exact folder" chip glyph — a folder with a plus, distinct from the
// plain FolderGlyph the recent-project chips use.
function FolderPlusGlyph({ className = "w-3 h-3" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 10.5v6m3-3H9m-6.75 2.25V6A2.25 2.25 0 014.5 3.75h4.629a1.5 1.5 0 011.06.44l2.122 2.12a1.5 1.5 0 001.06.44H19.5A2.25 2.25 0 0121.75 9v9.75A2.25 2.25 0 0119.5 21h-15a2.25 2.25 0 01-2.25-2.25z" />
    </svg>
  );
}

// Project-path helpers (inferHomeDir / resolveCustomPath / displayPath /
// inferProjectBase / buildProjectPathOptions) live in lib/utils so they're unit-tested.

// Picker hint rows render key names as <KeyCap> caps (the keyboard-shortcuts
// panel component) — never as plain text in the surrounding font.
function HintKeys({ keys, label }: { keys: string[]; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="inline-flex items-center gap-[2px]">
        {keys.map((k, i) => <KeyCap key={i} size="xs">{k}</KeyCap>)}
      </span>
      <span className="text-sol-text-dim/70">{label}</span>
    </span>
  );
}

const ALT_CAP = isMac ? "⌥" : "Alt";

// "Back to the input" after a picker exits: whatever was focused when it
// opened, else the composer textarea (the only textarea on the null-state
// surface) — so Enter lands you typing even if the picker was opened while
// focus sat on body.
function restorePickerFocus(prev: HTMLElement | null) {
  if (prev && prev !== document.body && document.contains(prev)) {
    prev.focus();
    return;
  }
  document.querySelector<HTMLTextAreaElement>("textarea")?.focus();
}

/** The most folders the expanded browse row draws; typing searches every one. */
const BROWSE_MAX = 50;

export function ProjectSwitcher({ conversation, handleRef, machineSlot, headline = false, modeSlot }: {
  conversation: ConversationData;
  handleRef?: React.MutableRefObject<PickerHandle | null>;
  // The new-session page's question over the chips ("What should we build in
  // <project>?"); the project name opens the folder search.
  headline?: boolean;
  // Where the worktree/cloud switches render. Omitted → the meta row under the
  // chips. Provided → portaled into the host's slot (the composer foot on the
  // new-session page), and the meta row goes.
  modeSlot?: HTMLElement | null;
  // Where the machine picker renders. Omitted → inline above the folder chips
  // (the standalone non-owner surface). Provided → portaled into the host's
  // slot (NewSessionView puts it on the Context line); null while the slot
  // element hasn't mounted yet, during which nothing renders.
  machineSlot?: HTMLElement | null;
}) {
  // Narrowed: only _id/project_path/git_root/owner_device_id/target_device_id are
  // read here, none of which change on a heartbeat — so the always-rendered
  // ProjectSwitcher no longer re-renders ~1×/s. Anything the machine row needs
  // must be listed HERE: a field left out reads back undefined, and reading it
  // through an `as any` cast silently defeats that (which is how the empty-roster
  // fallback below shipped broken once already). Keep the reads typed.
  // resolveLiveSessionId follows the row across the compose popup's stub→real rekey
  // (which deletes sessions[stub]); without it a folder click after the create lands
  // updates the backend but never moves the highlight, since storeSession goes stale.
  const storeSession = useInboxStore(useShallow((s) => {
    const sess = s.sessions[s.resolveLiveSessionId(conversation._id)];
    if (!sess) return undefined;
    return { _id: sess._id, team_id: sess.team_id, project_path: sess.project_path, git_root: sess.git_root, owner_device_id: sess.owner_device_id, target_device_id: sess.target_device_id, picked_device_id: sess.picked_device_id, picked_pool: sess.picked_pool, cloud_placement: sess.cloud_placement, finding: !!sess._filterProject?.finding };
  }));
  const isolatedToggle = useInboxStore((s) => s.isolatedWorktreeMode);
  // The composer's new project switch (NewSessionProjectToggle) words the question.
  const startsProject = useInboxStore((s) => !!s.sessions[conversation._id]?._newProject);
  // A composer bound to a task (lib/taskCompose) names the task over the question, which asks where to work on it.
  const taskSig = useComposeTaskSig(conversation._id);
  // An agent type with a cloud agent provider (Cursor: Cursor Cloud Agents):
  // "run in the cloud" is the provider's agent, carried as the launch model
  // key (cloud / cloud:<id>) the daemon already honours. With several (Codex:
  // Codex Cloud, the Agents API), the one the launch key names; the switch
  // turns on the first.
  const liveMeta = useLiveSessionMeta(conversation._id);
  const cloudLaunchKey = liveMeta?.agentType ? modelOptionKey(liveMeta.model, liveMeta.agentType) : undefined;
  const cloudSpec = cloudAgentProviderForLaunch(liveMeta?.agentType, cloudLaunchKey) ?? cloudAgentProvidersFor(liveMeta?.agentType)[0];
  // The machine the session will run from: the picked target, else its owner.
  const cloudDeviceId = storeSession?.target_device_id ?? storeSession?.owner_device_id ?? null;
  const cloudStatus = useCloudAgentStatus(cloudSpec, cloudDeviceId);
  const cloudConnectedTo = useCloudAgentConnectedTo();
  const cloudAgent = useMemo(() => {
    if (!cloudSpec || !liveMeta?.agentType) return undefined;
    const agentType = liveMeta.agentType;
    // The launch (model, ask mode, attempts) rides the launch model key.
    const launch = cloudAgentLaunch(agentType, cloudLaunchKey);
    const pick = (model: string) => void commitModelChange({
      conversationId: conversation._id,
      agentType,
      current: { model: liveMeta.model, effort: liveMeta.effort },
      sel: { model },
      blank: true,
    });
    return {
      spec: cloudSpec,
      lanes: cloudAgentProvidersFor(agentType),
      on: launch !== null,
      connected: cloudStatus.connected,
      problem: cloudStatus.problem,
      deviceId: cloudStatus.device?.device_id ?? null,
      // Turned on, and moved to a lane, where the person last ran: that lane and its model.
      // Turned on, a lane the machine can't drive now gives way to one it can.
      onToggle: () => pick(launch ? "default" : lastCloudLaunch(agentType, undefined, (lane) => !!cloudStatus.device && cloudConnectedTo(lane, cloudStatus.device)) ?? cloudSpec.modelPrefix),
      onPickLane: (lane: CloudAgentProviderSpec) => pick(lastCloudLaunch(agentType, lane) ?? lane.modelPrefix),
      ...(launch ? { launch, onSetLaunch: (change: Partial<CloudAgentLaunch>) => pick(cloudAgentLaunchKey(cloudSpec, { ...launch, ...change })) } : {}),
    };
  }, [cloudSpec, cloudLaunchKey, liveMeta?.agentType, liveMeta?.model, liveMeta?.effort, cloudStatus.connected, cloudStatus.problem?.kind, cloudStatus.problem?.sentence, cloudStatus.problem?.resetsAt, cloudStatus.device, cloudConnectedTo, conversation._id]);
  const convex = useConvex();

  // --- machine row --------------------------------------------------------
  // Devices heartbeat every ~30s, so this subscription re-renders the switcher a
  // couple of times a minute — cheap next to the per-second churn the narrowed
  // store selector above avoids, and the row can't be drawn without it.
  const roster = useSessionMachines();
  const recentProjects = useNewSessionProjects({ machines: roster });
  const folder = storeSession?.project_path || storeSession?.git_root || conversation.git_root || conversation.project_path;
  const listedTeam = folderTeam(recentProjects, folder);
  const sessionTeam = listedTeam === undefined ? storeSession?.team_id : listedTeam;
  // A machine chosen on purpose for this stub (by its launcher, or a chip click
  // before a remount) holds over the defaults; a defaulted stamp does not.
  const [pick, setPick] = useState(() => ({ id: initialMachinePick(storeSession), pool: !!storeSession?.picked_pool }));
  const pickedDeviceId = pickInForce(pick, storeSession);
  const devices = useMemo(() => teamMachines(roster, sessionTeam, [storeSession?.owner_device_id, pickedDeviceId]), [roster, sessionTeam, storeSession?.owner_device_id, pickedDeviceId]);
  // listDevices comes back sorted by last_seen; chips hold still instead.
  const machineChips = useMemo(() => [...devices].sort(compareMachineChips), [devices]);
  // Machine picker rests as a single pill showing where the session will run;
  // clicking it unfolds the full chip row for an explicit pick.
  const [machinesOpen, setMachinesOpen] = useState(false);
  const currentConvContext = useInboxStore((s) => s.currentConversation);
  // The context fallback can point at a TEAMMATE's session (team inbox) whose
  // checkout no machine of ours has — never present that as the current project.
  // Gate on the LIVE roster only: a persisted roster draws the chips at boot,
  // but a stale copy must not veto a freshly cloned checkout.
  const rosterLive = useInboxStore((s) => s.machineRosterLive);
  const ctxPath = [currentConvContext?.projectPath, currentConvContext?.gitRoot].find((p) => pathOnMyMachines(rosterLive ? devices : [], p));
  // While the filter's project is looked up there is no folder to name, the one on screen included.
  const finding = !!storeSession?.finding && !storeSession.project_path;
  const currentPath = finding ? undefined : storeSession?.project_path || storeSession?.git_root || conversation.git_root || conversation.project_path || ctxPath;
  // repoName, not a bare last segment: the filesystem root has none, and is
  // named "/" rather than left blank.
  const currentName = currentPath ? repoName(currentPath) : "";

  // Where the picker opens. Deterministic (owner → your saved default → your
  // last hand pick → the machine this client runs on → the machine holding
  // this checkout → stable tiebreak), so it can't change under the user
  // between the render that shows a chip and the send that acts on it. The
  // default and the pick are account-wide (sd-2611).
  const defaultDevice = useInboxStore((s) => s.clientState.ui?.default_device ?? null);
  const lastPickedDeviceId = useInboxStore((s) => s.clientState.ui?.last_picked_device_id ?? null);
  const localDeviceId = useLocalDeviceId(true);
  const ownerDeviceIdForPicker = storeSession?.owner_device_id ?? (conversation as any).owner_device_id ?? null;
  const machineOpts = useMemo(() => ({
    ownerDeviceId: ownerDeviceIdForPicker,
    projectPath: currentPath,
    defaultDevice,
    lastPicked: lastPickedDeviceId,
    localDeviceId,
  }), [ownerDeviceIdForPicker, currentPath, defaultDevice, lastPickedDeviceId, localDeviceId]);
  // The machine this session WILL run on, plus the two things that must agree
  // with it: what gets stamped, and which machine's folders we offer. The stamp
  // already on the row is the last-resort rung — `devices` reads empty on mount
  // and on any Convex reconnect, and without it that gap would drop the folder
  // list back to the cross-machine union while the stamp survived.
  const existingStamp = storeSession?.target_device_id ?? null;
  const { selectedDeviceId, scopeProjectsToDeviceId } = resolveMachineSelection(devices, {
    ...machineOpts,
    picked: pickedDeviceId ?? defaultSessionMachineId(devices, machineOpts),
    existingStamp,
  });
  // The machine the pill names. Offline machines stay pickable: a laptop
  // falls back server-side to an online machine with the repo, and a cloud
  // host boots when the session starts.
  const routedMachine = machineChips.find((d) => d.device_id === selectedDeviceId) ?? machineChips[0];
  const t = useT();
  // The cloud host to offer, if the user has one (offline included — a stopped
  // host is asleep, not gone).
  const cloudHost = useMemo(() => cloudHostOf(machineChips), [machineChips]);
  const pickedPool = storeSession?.picked_device_id === selectedDeviceId ? storeSession?.picked_pool?.name : undefined;
  // "Run in the cloud" is DERIVED from the routed machine, never stored beside
  // it: two independent states (the pick and a flag) is what let the two drift
  // — a laptop-owned eager row rendering as "Cloud Linux" without being parked,
  // OFF memory erased by a mirror. Held across an empty-roster gap by a ref
  // (`useDevices()` reads empty on mount and on any reconnect) so a reconnect
  // cannot flip the toggle. The store flag below is a write-only mirror for
  // surfaces that only need to know, reset when this composer unmounts: the
  // toggle really is THIS composer's override.
  const lastCloudModeRef = useRef(false);
  const cloudMode = routedMachine ? isCloudHost(routedMachine) : lastCloudModeRef.current;
  lastCloudModeRef.current = cloudMode;
  const setCloudSessionMode = useInboxStore((s) => s.setCloudSessionMode);
  useWatchEffect(() => { setCloudSessionMode(cloudMode); }, [cloudMode, setCloudSessionMode]);
  useWatchEffect(() => () => { setCloudSessionMode(false); }, [setCloudSessionMode]);
  // In cloud mode the isolated toggle is the WORKSPACE pick: on (default) =
  // its own worktree on the host, off = the host's main checkout (the store's
  // cloudSharedCheckout, reset whenever cloud mode flips). The local
  // isolatedWorktreeMode flag is never written from cloud mode: turning cloud
  // off must not strand the user with an isolated setting they never chose.
  const cloudShared = useInboxStore((s) => s.cloudSharedCheckout);
  const isolated = cloudMode ? !cloudShared : isolatedToggle;
  // What a cloud worktree starts from (persisted per device in clientUI).
  const cloudStartFrom = useInboxStore((s) => resolveCloudStartFrom(s.clientState.ui));

  // The project list is the person's, across every machine they have, and the
  // same whichever machine is selected (useNewSessionProjects). The machine is
  // a separate choice, and the stamp wins routing outright, so a project the
  // selected machine lacks never just lands there: routeProjectPick keeps a
  // cloud host (it clones what it is given) and otherwise moves the pill to a
  // machine holding the project before anything is sent (pickProject below).
  // What stays per machine is the folder BROWSE behind typed text, which that
  // machine's daemon answers; a cloud host has no listing of its own.
  const scopedDeviceId = cloudMode ? null : scopeProjectsToDeviceId;
  const suggestedPaths = useMemo(
    () => new Set(recentProjects.filter((p) => p.suggested).map((p) => p.path)),
    [recentProjects],
  );
  // The team a session in each folder will be shared with (its own rule, else
  // its repository's), shown on the chip so the folder choice carries its
  // consequence.
  const sharedWith = useMemo(
    () => new Map(recentProjects.map((p) => [p.path, { teamId: p.team_id ?? null, team: p.team_name ?? null }] as const)),
    [recentProjects],
  );
  const projectByPath = useMemo(() => new Map(recentProjects.map((p) => [p.path, p] as const)), [recentProjects]);
  // The current folder as a project: its row's other machines' checkouts ride
  // along, so the machine row can say which machines hold it.
  const currentProject = useMemo(() => projectOfPath(currentPath, recentProjects), [currentPath, recentProjects]);
  const visibleProjects = useMemo(() => frequentProjectChips(recentProjects, currentPath), [recentProjects, currentPath]);
  const remainingProjects = useMemo(() => {
    const shown = new Set(visibleProjects.map((p) => repoName(p.path).toLowerCase()));
    return browseProjectOrder(recentProjects.filter((p) => !shown.has(repoName(p.path).toLowerCase())));
  }, [recentProjects, visibleProjects]);

  // --- keyboard picker ---------------------------------------------------
  // The chip row doubles as a keyboard listbox. It is dormant for mouse users
  // (renders exactly as before); ⌥↑ anywhere in the new-session view
  // activates it (NewSessionView's chord router).
  const [picking, setPicking] = useState(false);
  const [filter, setFilter] = useState("");
  const [hi, setHi] = useState(0);
  // Machine-root suggestions start collapsed on every picker open; one click
  // on the "N more folders" row reveals them for that open only.
  const [showSuggested, setShowSuggested] = useState(false);
  const pickerRef = useRef<HTMLInputElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  // Home dir inferred from real local roots, so "~/…" resolves to the same place
  // the daemon would cd to — until the daemon's own listing says for sure.
  const inferredHome = useMemo(
    () => inferHomeDir([currentPath, ...recentProjects.map((p: { path: string }) => p.path)]),
    [currentPath, recentProjects],
  );

  // The base a bare folder name resolves under — a sibling of the current
  // project (its parent dir), so typing "weekend-hack" means the folder next to
  // the one you're in, not a dead end.
  const projectBase = useMemo(
    () => inferProjectBase(currentPath, recentProjects.map((p: { path: string }) => p.path), inferredHome),
    [currentPath, recentProjects, inferredHome],
  );

  // The machine's real folders behind the typed text (shell-completion style),
  // from the daemon on THIS machine — and only while the session routes here:
  // a cloud session's folders live on the host, another machine's on it.
  const { listing: diskListing, home: diskHome, unreachable: listingUnreachable, asking: listingAsking } = useDirListing(convex, filter, inferredHome, projectBase, {
    enabled: picking && !cloudMode,
    deviceId: scopedDeviceId,
  });
  const homeDir = diskHome ?? inferredHome;
  // A bare name (no slash) is also searched for anywhere under home.
  const foundDirs = useDirSearch(convex, isExplicitPath(filter) || filter.includes("/") ? null : filter, {
    enabled: picking && !cloudMode,
    deviceId: scopedDeviceId,
  });

  // The routed machine's daemon could not be asked (offline, another
  // machine's disk, a lookup that failed in the last 30s): the picker says so
  // by name rather than reading as "no match"; recents and typed paths stay.
  const folderListUnreachable = !!filter.trim() && !cloudMode && !!(listingUnreachable || foundDirs?.unreachable);
  // Another machine's folders come through the backend: a quiet sign while the answer is on its way.
  const folderListAsking = !!filter.trim() && !cloudMode && !folderListUnreachable && !!(listingAsking || foundDirs?.asking);

  const hiddenCount = Math.min(remainingProjects.length, BROWSE_MAX - visibleProjects.length + (currentPath ? 1 : 0));

  // Typing filters all projects. A synthetic "open this folder" entry
  // rides at the end so ANY folder is reachable, not just previously-used ones:
  // an explicit path (absolute or ~/…) always offers it; a bare name resolves
  // against the project base and offers it only when nothing in recents matches
  // (so plain filtering — "co" → codecast — stays clean). The daemon's
  // start_session takes the cwd verbatim, so the fully-resolved path is all it
  // needs, and the chip shows that path so a wrong base guess is visible first.
  const pickList = useMemo<(ProjectPathOption & { extra?: boolean })[]>(() => {
    if (filter.trim()) {
      return buildProjectPathOptions({
        query: filter,
        recentPaths: recentProjects.map((p: { path: string }) => p.path),
        home: homeDir,
        base: projectBase,
        currentPath,
        listing: diskListing,
        found: foundDirs,
      });
    }
    // Unfiltered browse opens on EXACTLY the resting row — same chips, same
    // order (visibleProjects). Opening the picker must not silently grow the
    // list; everything else (rarely-used projects, then the machines' never-
    // used project folders) sits behind the one "N more folders" row until
    // expanded, capped at BROWSE_MAX. Typing still searches all of them.
    const head = visibleProjects.map((p) => ({ path: p.path }));
    if (!showSuggested) return head;
    return head.concat(remainingProjects.slice(0, hiddenCount).map((p) => ({ path: p.path, extra: true })));
  }, [filter, recentProjects, currentPath, remainingProjects, visibleProjects, hiddenCount, homeDir, projectBase, showSuggested, diskListing, foundDirs]);

  const firstExtraIdx = useMemo(() => pickList.findIndex((p) => (p as { extra?: boolean }).extra), [pickList]);

  // Distinguish "you typed the folder you're already in" from a real miss.
  const filterIsCurrent = !!currentPath && resolveCustomPath(filter, homeDir, projectBase) === currentPath;

  const clampedHi = Math.min(hi, Math.max(0, pickList.length - 1));

  const exitPicker = useCallback((restoreFocus = true) => {
    setPicking(false);
    setFilter("");
    if (restoreFocus) restorePickerFocus(prevFocusRef.current);
  }, []);

  const focusPicker = useCallback(() => {
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    setFilter("");
    setHi(Math.max(0, visibleProjects.findIndex((p) => p.path === currentPath)));
    setShowSuggested(false);
    setPicking(true);
    return true;
  }, [visibleProjects, currentPath]);

  // The composer's held-send notice asks for this session's picker.
  useWatchEffect(() => onFolderPickRequest([conversation._id, storeSession?._id], focusPicker), [conversation._id, storeSession?._id, focusPicker]);

  // Focus the filter input AFTER the commit that mounts it. focusPicker is
  // called from a native window listener (the ⌥-chord router), where React 18
  // batches the state update past any rAF — an immediate/rAF focus() races the
  // mount and silently leaves focus where it was.
  useWatchEffect(() => {
    if (picking) pickerRef.current?.focus();
  }, [picking]);

  // `forceDeviceId` is how a machine chip re-routes a session whose folder isn't
  // changing (undefined = "whatever the machine row has selected"; null = clear
  // back to auto-routing), so passing it also defeats the same-path no-op guard.
  // A null/empty `projectPath` WITH a forceDeviceId means "reconfigure the
  // machine only": a pathless eager row (a task's context chat) can still be
  // parked on the host or un-parked back to a laptop.
  const handleSwitch = useCallback(async (projectPath: string | null, forceIsolated?: boolean, forceDeviceId?: string | null, opts: { onlyCloudPark?: boolean } = {}) => {
    const trimmed = (projectPath ?? "").trim();
    const machineOnly = !trimmed && forceDeviceId !== undefined;
    if (!trimmed && !machineOnly) return;
    // In cloud mode the target is the host the dropdown ROUTES to (there can
    // be more than one), falling back to the first host only if the routed
    // machine somehow is not one.
    const routedHostId = routedMachine && isCloudHost(routedMachine) ? routedMachine.device_id : cloudHost?.device_id ?? null;
    const targetDeviceId = forceDeviceId !== undefined ? forceDeviceId : (cloudMode ? routedHostId : scopedDeviceId);
    if (!machineOnly && trimmed === currentPath && !forceIsolated && forceDeviceId === undefined) return;
    const target = targetDeviceId ? machineChips.find((d) => d.device_id === targetDeviceId) : undefined;
    // ONE predicate (shared with createSessionFromStub and the server's start
    // chokepoint) decides whether the host needs a laptop to prepare it. A
    // folder the host already holds (~/work/<repo> and its worktrees) is a
    // plain start there; "ambiguous" parks — the user chose the host from a
    // laptop folder list, and the explicit cloud_device_id tells the server so.
    const locals = machineChips.filter((d) => !d.is_remote && d.bot_name === undefined);
    const cloudPark = cloudParkNeeded({ target, locals, path: trimmed });
    // The shared toggle only means something for a park; a native host
    // folder has no worktree-or-root choice to re-issue.
    if (opts.onlyCloudPark && !cloudPark) return;
    const id = storeSession?._id || conversation._id;
    // A profile the target machine lacks is left, as the picker already shows: the server refuses the switch otherwise.
    const dropClaudeProfile = machineSwitchDropsClaudeProfile(storeSession as any, cloudPark ? target : targetDeviceId ? machineChips.find((d) => d.device_id === targetDeviceId) : undefined) && !!targetDeviceId;
    // Always push the switch to the daemon so it kills + recreates the tmux at
    // the new cwd. A cloud session's worktree is made on the HOST by the daemon that
    // prepares it. Asking the local daemon for one here would make a second,
    // unused worktree on this machine and route the session at it. Every
    // other target ships the user's REAL toggle (isolatedToggle), never the
    // cloud-locked `isolated`: leaving cloud mode for a laptop runs while
    // cloudMode is still true in this closure, and shipping it would make the
    // un-park build a laptop worktree nobody asked for (a host-native plain
    // start would likewise ask for a worktree inside a worktree).
    // The workspace and seed picks are read at send time, not from the closure:
    // the shared toggle (and the start-from pick) set the flag and re-park in the same tick.
    await commitProjectSwitch({
      id,
      path: machineOnly ? undefined : trimmed,
      dropClaudeProfile,
      args: () => switchReconfigureArgs({
        dropClaudeProfile,
        machineOnly,
        path: trimmed,
        cloudPark,
        targetDeviceId: cloudPark ? target!.device_id : targetDeviceId,
        isolated: forceIsolated ?? isolatedToggle,
        cloudShared: useInboxStore.getState().cloudSharedCheckout,
        cloudStartFrom: resolveCloudStartFrom(useInboxStore.getState().clientState.ui),
      }),
    });
  }, [storeSession, conversation._id, currentPath, isolatedToggle, cloudMode, cloudHost, routedMachine, machineChips, scopedDeviceId]);

  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  const setSessionTargetDevice = useInboxStore((s) => s.setSessionTargetDevice);
  const stubId = storeSession?._id || conversation._id;
  // A project from the person's list. It runs on the selected machine when
  // that machine can serve it (its own checkout when it holds one); otherwise
  // the pill moves to a machine holding it, and the stamp follows the pill.
  const pickProject = useCallback((project: { path: string; checkouts?: string[] }) => {
    const route = routeProjectPick(machineChips, project, { ...machineOpts, selectedDeviceId });
    if (!route.moved) {
      handleSwitch(route.path);
      return;
    }
    setPick({ id: route.deviceId, pool: false });
    setSessionTargetDevice(stubId, route.deviceId, { picked: true });
    handleSwitch(route.path, undefined, route.deviceId);
  }, [machineChips, machineOpts, selectedDeviceId, handleSwitch, setSessionTargetDevice, stubId]);

  // A picker row: a folder to switch to, or one to CREATE first. Creation is
  // optimistic — the switch goes out on the assumption the daemon's mkdir
  // lands (it's one syscall away); a refusal surfaces as a toast.
  const pickOption = useCallback((p: ProjectPathOption) => {
    if (p.create) {
      createProjectFolder(convex, p.path, scopedDeviceId).catch((err) => {
        toast.error(err instanceof Error ? err.message : "Couldn't create folder");
      });
    }
    // A typed path or a folder the machine's daemon listed is that machine's
    // own; only a row of the person's project list is routed.
    const listed = !p.custom && !p.disk ? projectByPath.get(p.path) : undefined;
    if (listed) pickProject(listed);
    else handleSwitch(p.path);
  }, [convex, scopedDeviceId, handleSwitch, projectByPath, pickProject]);

  // Tab descends into the highlighted folder: the text becomes that path with
  // a trailing slash, which lists its children.
  const descendInto = useCallback((p: ProjectPathOption) => {
    setFilter(displayPath(p.path, homeDir) + "/");
    setHi(0);
  }, [homeDir]);

  // Picking a machine moves the (still blank) session there right away rather
  // than waiting on a folder pick the user may never make. That reconfigure only
  // bites when the conversation already exists server-side; every new-session
  // surface defers its create, so the stamp below is what usually carries the
  // choice — see createSessionFromStub.
  const handleMachinePick = useCallback((d: SessionMachine, pool = false) => {
    // The DROPDOWN is the standing choice: every transition goes through the
    // pure helpers so cloudMode === isCloudHost(picked) holds by construction.
    const next = machineSelectionAfterPick(d);
    setPick({ id: next.pickedDeviceId, pool: pool && !!d.routing_pool });
    setSessionTargetDevice(stubId, next.pickedDeviceId, { picked: true, pool: pool ? d.routing_pool : undefined });
    // Remember the choice: it becomes the picker's default for subsequent NEW
    // sessions, which is what makes "explicit every time" cost one click total
    // rather than one click per session. A cloud host is a legitimate standing
    // pick, honoured even while it sleeps.
    updateClientUI({ last_picked_device_id: d.device_id });
    // Same project, THAT machine's checkout: keep the stored path truthful for
    // where the session now routes (the daemon would remap by repo name anyway,
    // but the label/tooltip shouldn't show a path the machine doesn't have). A
    // cloud host is never remapped to its own roots: the laptop path is the
    // evidence the placement predicate needs. No folder yet → machine only.
    // A pool keeps the folder too: the project list says whose team it is, and
    // the session may go to another member than this one.
    const remapped = currentProject && !pool ? projectPathOnPick(d, currentProject) : null;
    handleSwitch(remapped, undefined, d.device_id);
  }, [currentProject, handleSwitch, updateClientUI, setSessionTargetDevice, stubId]);

  // "Run in the cloud" is THIS composer's override: it moves the component-
  // local pick (on → the cloud host; off → what the ladder picks among the
  // non-cloud machines) and remembers nothing — a mode toggle must not repoint
  // every future new session at the cloud box; the dropdown does that. It DOES
  // reconfigure an existing row: on parks it on the host, off un-parks it.
  const toggleCloudMode = useCallback(() => {
    const next = machineSelectionAfterCloudToggle(machineChips, machineOpts, !cloudMode);
    if (next.pickedDeviceId === null && !cloudMode) return;
    setPick({ id: next.pickedDeviceId, pool: false });
    setSessionTargetDevice(stubId, next.pickedDeviceId, { picked: true });
    handleSwitch(currentPath ?? null, undefined, next.pickedDeviceId);
  }, [cloudMode, machineChips, machineOpts, currentPath, handleSwitch, setSessionTargetDevice, stubId]);

  // Stamp the selection on the stub row so it rides the deferred create — the
  // machine shown in the row is the machine it runs on, whether or not the user
  // touched the picker. Previously only a move OFF the default was stamped, and
  // an unstamped session was re-decided server-side at send time by a
  // `last_seen` tiebreak that flips between idle machines on its own.
  useWatchEffect(() => {
    // Never clear on a null. Null now means only "the device roster hasn't
    // loaded yet" — `useDevices()` starts empty, so defaultMachineId returns null
    // on the first render(s). Writing that through would wipe a stamp an earlier
    // mount already made, silently returning the session to server-side routing.
    // There is no longer any path that intentionally clears the selection: every
    // chip click names a machine.
    if (!selectedDeviceId) return;
    setSessionTargetDevice(storeSession?._id || conversation._id, selectedDeviceId);
  }, [storeSession?._id, conversation._id, selectedDeviceId, setSessionTargetDevice]);

  // Hand the imperative surface up to NewSessionView's ⌥-chord router.
  // Re-assigned every render so isOpen/commitAndClose read fresh state.
  useWatchEffect(() => {
    if (!handleRef) return;
    handleRef.current = {
      focus: focusPicker,
      isOpen: () => picking,
      move: (delta) => {
        setHi((i) => (pickList.length ? (i + delta + pickList.length) % pickList.length : 0));
        return pickList.length > 0;
      },
      commitAndClose: () => {
        const sel = pickList[clampedHi];
        if (sel) pickOption(sel);
        exitPicker(false);
      },
    };
  });
  useWatchEffect(() => () => { if (handleRef) handleRef.current = null; }, [handleRef]);

  // Focus lives in a real <input> (below) so the global capture-phase shortcut
  // dispatcher treats us as "typing" and suppresses single-letter hotkeys
  // (f/t/d/…). Letters + Backspace are handled natively by the input (onChange);
  // we only intercept the keys that drive chip selection. Option+H/L mirror
  // Left/Right while the arrow-key path remains available.
  const handlePickerKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowRight" || (e.altKey && e.code === "KeyL")) {
      e.preventDefault();
      setHi((i) => (pickList.length ? (i + 1) % pickList.length : 0));
      return;
    }
    if (e.key === "ArrowLeft" || (e.altKey && e.code === "KeyH")) {
      e.preventDefault();
      setHi((i) => (pickList.length ? (i - 1 + pickList.length) % pickList.length : 0));
      return;
    }
    const sel = pickList[Math.min(hi, Math.max(0, pickList.length - 1))];
    if (e.key === "Enter") {
      e.preventDefault();
      if (sel) pickOption(sel);
      exitPicker();
      return;
    }
    // Tab while typing completes into the highlighted folder (shell-style);
    // with nothing typed it drops back to the message box like ↓/Esc do
    // (⌥↓ — handled by the chord router before we see it — commits and
    // moves on to the agent row).
    if (e.key === "Tab" && !e.shiftKey && filter.trim() && sel && !sel.custom) {
      e.preventDefault();
      descendInto(sel);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      exitPicker();
    }
  }, [pickList, hi, filter, pickOption, descendInto, exitPicker]);

  const hostLoads = useHostLoads();
  // The session's team may turn cloud hosting off (Managed devices); its choices lock.
  const cloudRefusal = usePolicyRefusal("cloud_hosts_disabled", policyTeamOf("conversations", conversation));
  useSyncTeamMachines();
  // Team machines you are not on: a string, so a machine's minute-by-minute
  // load moving re-renders nothing here.
  const joinableSig = useInboxStore((s) => s.teamMachines
    .filter((m) => m.team_id === sessionTeam && !myMembership(m, s.currentUser?._id))
    .map((m) => `${m._id}\u0001${m.name}`).join("\u0002"));
  const joinable = useMemo(
    () => (joinableSig ? joinableSig.split("\u0002").map((x) => { const [id, name] = x.split("\u0001"); return { id, name }; }) : []),
    [joinableSig],
  );

  // Mouse-first, and hidden entirely for the single-machine case so that
  // experience is untouched. Rests collapsed as one pill (the machine the
  // session will run on); a click unfolds the full chip row.
  const machineUi = (
    <MachineChips
      loads={hostLoads}
      machines={machineChips}
      selectedPool={pickedPool}
      selectedDeviceId={selectedDeviceId}
      lacksProject={currentProject ? (d) => machineLacksProject(d, currentProject) : undefined}
      projectName={currentName}
      open={machinesOpen}
      onOpen={() => setMachinesOpen(true)}
      onPick={(d, pool) => { handleMachinePick(d, pool); setMachinesOpen(false); }}
      onShare={() => useInboxStore.getState().openSettingsModal("devices")}
      joinable={joinable}
      onJoin={() => useInboxStore.getState().openSettingsModal("devices")}
      cloudRefusal={cloudRefusal}
    />
  );

  const modeProps: SessionModeTogglesProps = {
    cloudAgent,
    // In the cloud, the machine or pool picked; the default host is only what turning it on would give.
    cloudHost: cloudMode && routedMachine ? routedMachine : cloudHost,
    cloudPool: cloudMode ? pickedPool : undefined,
    cloudMode,
    cloudToggleEnabled: cloudToggleAvailable(machineChips, cloudMode),
    cloudRefusal,
    onToggleCloud: toggleCloudMode,
    isolated,
    onToggleIsolated: () => {
      const turningOn = !isolated;
      useInboxStore.getState().setIsolatedWorktreeMode(turningOn);
      if (turningOn && currentPath) {
        handleSwitch(currentPath, true);
      }
    },
    shared: cloudMode && cloudShared,
    onToggleShared: () => {
      useInboxStore.getState().setCloudSharedCheckout(isolated);
      // A row the machine pick already parked on the host re-parks with
      // the new mode (the child in flight is superseded). A deferred
      // stub reads the flag at send time, and a row the host already
      // placed keeps its checkout: neither is touched here.
      if (currentPath && storeSession?.cloud_placement === "pending" && routedMachine && isCloudHost(routedMachine)) {
        handleSwitch(currentPath, undefined, routedMachine.device_id, { onlyCloudPark: true });
      }
    },
    startFrom: cloudStartFrom,
    onSetStartFrom: (v) => {
      useInboxStore.getState().setCloudStartFrom(v);
      // Same rule as the shared toggle: a parked row re-parks with the
      // new seed choice, a deferred stub reads it at send time.
      if (currentPath && storeSession?.cloud_placement === "pending" && routedMachine && isCloudHost(routedMachine)) {
        handleSwitch(currentPath, undefined, routedMachine.device_id, { onlyCloudPark: true });
      }
    },
  };
  // The placement menu's pick, as the switches' transitions: leave the cloud
  // first, then set the local worktree flag. A deferred stub reads the flag
  // at send time; a created row is re-pointed by the cloud toggle's own
  // reconfigure when it leaves the host, else by an isolated re-switch here.
  const pickPlacement = (placement: SessionPlacement) => {
    const cloudOn = cloudAgent ? cloudAgent.on : cloudMode;
    if (placement === "cloud") {
      if (!cloudOn) (cloudAgent ? cloudAgent.onToggle : toggleCloudMode)();
      return;
    }
    const wantIsolated = placement === "worktree";
    if (isolatedToggle !== wantIsolated) useInboxStore.getState().setIsolatedWorktreeMode(wantIsolated);
    if (cloudOn) (cloudAgent ? cloudAgent.onToggle : toggleCloudMode)();
    else if (wantIsolated && currentPath) handleSwitch(currentPath, true);
  };

  return (
    <div className="flex flex-col items-center gap-3">
      {modeSlot && createPortal(<SessionPlacementMenu {...modeProps} onPick={pickPlacement} />, modeSlot)}
      {headline && <ComposeTaskLine sig={taskSig} />}
      {headline && (
        <h1 className="mb-1 text-center text-xl sm:text-2xl font-medium tracking-tight text-sol-text">
          {currentPath ? <>
            {startsProject ? "Start a project in" : taskSig ? "Work on it in" : "What should we build in"}{" "}
            <button
              type="button"
              onClick={focusPicker}
              title={`${currentPath}: search folders or paste any path`}
              className="underline decoration-sol-cyan/60 decoration-2 underline-offset-[6px] hover:text-sol-cyan transition-colors"
            >{currentName}</button>{startsProject || taskSig ? "" : "?"}
          </> : <>
            {/* No folder yet: the session can't start without one, and Send
                stays held (MessageInput) until one is picked. */}
            <button
              type="button"
              onClick={focusPicker}
              title="Search folders or paste any path"
              className="underline decoration-sol-cyan/60 decoration-2 underline-offset-[6px] text-sol-cyan hover:text-sol-text transition-colors"
            >{finding ? "Finding the project's folder" : "Pick a folder"}</button>{finding ? "" : startsProject ? " for the project" : " to start"}
          </>}
        </h1>
      )}
      {machineSlot === undefined
        ? machineUi
        : machineUi && machineSlot
          ? createPortal(machineUi, machineSlot)
          : null}

      {!headline && !currentPath && (
        <button type="button" onClick={focusPicker} className="text-xs text-sol-cyan hover:text-sol-text transition-colors">Pick a folder to start</button>
      )}

      <div
        className={`rounded-lg transition-all ${picking ? "w-full max-w-3xl ring-1 ring-sol-cyan/40 bg-sol-cyan/[0.03] p-2" : ""}`}
      >
        {picking && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 pb-2 mb-2 border-b border-sol-cyan/20">
            <Search className="w-3.5 h-3.5 shrink-0 text-sol-cyan/70" />
            <input
              ref={pickerRef}
              value={filter}
              onChange={(e) => { setFilter(e.target.value); setHi(0); }}
              onKeyDown={handlePickerKeyDown}
              onBlur={() => exitPicker(false)}
              placeholder="search or paste a path"
              spellCheck={false}
              autoComplete="off"
              className="flex-1 min-w-[12rem] bg-transparent text-xs font-mono text-sol-cyan placeholder:text-sol-text-dim outline-none border-0 p-0"
            />
            <span className="inline-flex items-center gap-2 text-meta font-mono">
              <HintKeys keys={["←", "→"]} label="move" />
              <HintKeys keys={["↵"]} label={pickList[clampedHi]?.create ? "create" : pickList[clampedHi]?.custom ? "open" : "select"} />
              {filter.trim() && pickList[clampedHi] && !pickList[clampedHi].custom && (
                <HintKeys keys={["Tab"]} label="into" />
              )}
              <HintKeys keys={[ALT_CAP, "↓"]} label="agent" />
              <HintKeys keys={["Esc"]} label="back" />
            </span>
          </div>
        )}
        <div className="flex flex-wrap justify-center gap-1.5">
        {picking ? (
          <>
          {folderListUnreachable && (
            <span data-cc-folders-unreachable className="w-full text-center text-xs text-sol-orange px-2.5 py-1">
              {routedMachine ? <>Can&apos;t list folders on {deviceDisplayName(routedMachine)}</> : "Can't list this machine's folders"}
            </span>
          )}
          {folderListAsking && (
            <span data-cc-folders-asking role="status" className="w-full text-center text-meta text-sol-text-dim px-2.5">
              {routedMachine ? t("Listing folders on {name}", { name: deviceDisplayName(routedMachine) }) : t("Listing folders")}
            </span>
          )}
          {pickList.length === 0 ? (
            !folderListUnreachable && !folderListAsking && <span className="text-xs text-sol-text-dim px-2.5 py-1">
              {filterIsCurrent ? "already in this folder" : <>no match for &ldquo;{filter}&rdquo;</>}
            </span>
          ) : (
            pickList.map((p, i) => {
              const isHi = i === clampedHi;
              const isCurrent = p.path === currentPath;
              return (
                <Fragment key={p.path}>
                  {i === firstExtraIdx && (
                    <span className="w-full mt-1.5 mb-0.5 flex items-center gap-2 text-meta text-sol-text-dim/80">
                      <span className="flex-1 border-t border-sol-border/40" />
                      more folders
                      <span className="flex-1 border-t border-sol-border/40" />
                    </span>
                  )}
                  <button
                    // onMouseDown (not onClick) + preventDefault keeps the filter
                    // input focused so the click isn't lost to an onBlur teardown.
                    onMouseDown={(e) => { e.preventDefault(); pickOption(p); exitPicker(); }}
                    {...hoverFocus(() => setHi(i))}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md border transition-all max-w-[min(100%,22rem)] ${
                      isHi
                        ? "border-sol-cyan/70 bg-sol-cyan/15 text-sol-cyan ring-1 ring-sol-cyan/50"
                        : p.custom
                          ? "border-dashed border-sol-cyan/40 text-sol-cyan/80"
                          : isCurrent
                            ? "border-sol-cyan/60 bg-sol-cyan/15 text-sol-cyan font-medium"
                            : "border-sol-border/40 text-sol-text-dim"
                    } ${!isHi && (suggestedPaths.has(p.path) || (p.disk && !p.repo)) ? "opacity-60" : ""}`}
                    title={p.disk ? `${p.path}${p.repo ? " (git repository)" : ""}` : p.path}
                  >
                    {p.custom ? <FolderPlusGlyph className="w-3 h-3 shrink-0" /> : <FolderGlyph />}
                    {p.custom ? (
                      <span className="truncate">
                        <span className="opacity-60">{p.create ? "create " : "open "}</span>
                        <span className="font-mono">{displayPath(p.path, homeDir)}</span>
                      </span>
                    ) : p.found ? (
                      <span className="truncate">
                        <span>{p.path.split("/").filter(Boolean).pop()}</span>
                        <span className="ml-1.5 font-mono opacity-50">{displayPath(p.path.slice(0, p.path.lastIndexOf("/")), homeDir)}</span>
                      </span>
                    ) : (
                      <span>{repoName(p.path)}</span>
                    )}
                    <SharedWithMark {...sharedWith.get(p.path)} />
                  </button>
                </Fragment>
              );
            })
          )}
          {!filter.trim() && !showSuggested && hiddenCount > 0 && (
            <button
              // onMouseDown + preventDefault, same as the chips: keep the
              // filter input focused so expanding doesn't blur-close the picker.
              onMouseDown={(e) => { e.preventDefault(); setShowSuggested(true); }}
              className="w-full mt-1.5 mb-0.5 flex items-center gap-2 text-meta text-sol-text-dim/70 hover:text-sol-text transition-colors"
            >
              <span className="flex-1 border-t border-sol-border/40" />
              <span className="inline-flex items-center gap-1">
                {hiddenCount} more folders
                <ChevronDown className="w-3 h-3" />
              </span>
              <span className="flex-1 border-t border-sol-border/40" />
            </button>
          )}
          </>
        ) : (
          <>
            {visibleProjects.map((p) => {
              const name = repoName(p.path);
              const selected = p.path === currentPath;
              return (
                <button
                  key={p.path}
                  onClick={() => selected ? handleSwitch(p.path) : pickProject(p)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md border transition-all ${
                    selected
                      ? "border-sol-cyan/60 bg-sol-cyan/15 text-sol-cyan font-medium"
                      : "border-sol-border/40 text-sol-text-dim hover:text-sol-text hover:border-sol-cyan/40 hover:bg-sol-cyan/5"
                  }`}
                  title={p.path}
                >
                  <FolderGlyph />
                  <span>{name}</span>
                  <SharedWithMark {...sharedWith.get(p.path)} />
                </button>
              );
            })}
            <button
              onClick={focusPicker}
              title="Search folders or paste any path"
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-md border border-dashed border-sol-border/50 text-sol-text-dim hover:text-sol-cyan hover:border-sol-cyan/40 hover:bg-sol-cyan/5 transition-all"
            >
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 12a.75.75 0 11-1.5 0 .75.75 0 011.5 0zM12.75 12a.75.75 0 11-1.5 0 .75.75 0 011.5 0zM18.75 12a.75.75 0 11-1.5 0 .75.75 0 011.5 0z" />
              </svg>
              <span>other</span>
            </button>
          </>
        )}
        </div>
      </div>

      {/* One quiet meta row instead of three stacked ones: label, worktree
          toggle, keyboard hints. While picking, the search input rides the top
          of the picker box and these hints hide. Kept to the picker's width,
          so a cloud agent's options wrap inside the column instead of
          spanning the pane. */}
      {!picking && currentPath && <FolderSyncControl folder={currentPath} />}

      {modeSlot === undefined && <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 max-w-3xl">
        <NewSessionBucketPill conversation={conversation} />

        <SessionModeToggles {...modeProps} />

        {!picking && recentProjects.length > 0 && (
          <button
            onClick={focusPicker}
            className="inline-flex items-center gap-2.5 text-meta opacity-40 hover:opacity-90 transition-opacity"
          >
            <HintKeys keys={[ALT_CAP, "K"]} label="pick folder" />
            <HintKeys keys={[ALT_CAP, "J"]} label="pick agent" />
          </button>
        )}
      </div>}

    </div>
  );
}


/** The agent a new-session surface has chosen, read off the live row.
 *  Narrowed: only _id/agent_type are read here, and neither churns on a
 *  heartbeat. resolveLiveSessionId follows the row across the compose popup's
 *  stub to real rekey (see ProjectSwitcher) so an agent click after the create
 *  lands isn't lost. */
function useNewSessionAgent(conversation: ConversationData) {
  const storeSession = useInboxStore(useShallow((s) => {
    const sess = s.sessions[s.resolveLiveSessionId(conversation._id)];
    if (!sess) return undefined;
    return { _id: sess._id, agent_type: sess.agent_type };
  }));
  // A row with no agent yet starts with the viewer's default, the same rule
  // createSessionFromStub applies to it.
  const fallbackAgent = useDefaultAgentType();
  const currentAgent: string = storeSession?.agent_type || conversation.agent_type || fallbackAgent;
  return { storeSession, currentAgent };
}

function AgentSwitcher({ conversation, showWorkflow, onToggleWorkflow, selectedWorkflowId, onSelectWorkflow, workflows, handleRef, compact = false }: {
  conversation: ConversationData;
  // One dropdown (agent) beside the model pill, for the composer foot,
  // instead of the row of agent chips.
  compact?: boolean;
  showWorkflow: boolean;
  onToggleWorkflow: () => void;
  selectedWorkflowId: string;
  onSelectWorkflow: (id: string) => void;
  workflows: Array<{ _id: string; name: string }> | undefined;
  handleRef?: React.MutableRefObject<PickerHandle | null>;
}) {
  const convCommand = useInboxStore((s) => s.convCommand);
  const { storeSession, currentAgent } = useNewSessionAgent(conversation);
  const hosted = isHostedAgentType(currentAgent);
  // The viewer's pinned agents (shared with the mobile sheet) and the hosted
  // assistant when pinned, plus the one this session already runs. This
  // surface keys by the convex spelling. A row the server already holds
  // cannot cross between local and hosted (agentTypeChangeRefusal), so a
  // created blank offers only its own side; a stub may still pick either.
  // Where only the assistant can answer (no machine) it is the
  // whole row, pinned or not: a local agent there has nothing to run on.
  const pinned = usePinnedPickerOptions(fromConvexAgentType(currentAgent));
  const onlyHosted = useOnlyHostedAgent();
  const created = isConvexId(storeSession?._id || conversation._id);
  const launchDevice = useRosterDevice(launchDeviceId(useLiveSessionMeta(storeSession?._id || conversation._id)));
  const AGENT_OPTIONS = useMemo(
    () => (onlyHosted ? AGENT_PICKER_OPTIONS.filter((a) => isHostedAgentType(a.convexType)) : pinned)
      .filter((a) => !created || agentTypeChangeRefusal(currentAgent, a.convexType) === null)
      // An agent the machine lacks cannot start there; the one already chosen stays in view.
      .filter((a) => a.convexType === currentAgent || !lacksAgent(launchDevice, a.convexType))
      .map((a) => ({ type: a.convexType, label: a.label })),
    [onlyHosted, pinned, created, currentAgent, launchDevice],
  );

  const handleAgentSwitch = useCallback(async (agentType: ConvexAgentType) => {
    if (agentType === currentAgent) return;
    try {
      const id = storeSession?._id || conversation._id;
      useInboxStore.getState().setConversationAgent(id, agentType);
      // "Last used" for the next new session, on every device.
      useInboxStore.getState().updateClientUI({ last_picked_agent: agentType });

      if (isConvexId(id)) {
        convCommand(id, "reconfigureSession", {
          agent_type: agentType,
        }).catch((err) => {
          if (isParkedDispatchError(err)) return;
          toastWriteError(err, "Failed to switch agent");
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to switch agent");
    }
  }, [storeSession, conversation._id, convCommand, currentAgent]);

  // --- keyboard mode (mirrors the project picker's) -----------------------
  // Entered via ⌥↓ from NewSessionView's chord router. Focus is held in a
  // real (1px, read-only) <input> so the capture-phase shortcut dispatcher
  // treats this as typing and single letters can't fire global hotkeys.
  const [picking, setPicking] = useState(false);
  const [hi, setHi] = useState(0);
  const holderRef = useRef<HTMLInputElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const exitAgentPicker = useCallback((restoreFocus = true) => {
    setPicking(false);
    if (restoreFocus) restorePickerFocus(prevFocusRef.current);
  }, []);

  const focusAgentPicker = useCallback(() => {
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    setHi(Math.max(0, AGENT_OPTIONS.findIndex((a) => a.type === currentAgent)));
    setPicking(true);
    return true;
  }, [currentAgent, AGENT_OPTIONS]);

  const moveAgentPicker = useCallback((delta: -1 | 1) => {
    if (!picking) prevFocusRef.current = document.activeElement as HTMLElement | null;
    setHi((i) => {
      const currentIndex = Math.max(0, AGENT_OPTIONS.findIndex((a) => a.type === currentAgent));
      const base = picking ? i : currentIndex;
      return (base + delta + AGENT_OPTIONS.length) % AGENT_OPTIONS.length;
    });
    setPicking(true);
    return true;
  }, [currentAgent, picking, AGENT_OPTIONS]);

  // Post-commit focus — same race as the project picker's (see note there).
  useWatchEffect(() => {
    if (picking) holderRef.current?.focus();
  }, [picking]);

  const handleAgentKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowRight" || (e.altKey && e.code === "KeyL")) {
      e.preventDefault();
      setHi((i) => (i + 1) % AGENT_OPTIONS.length);
      return;
    }
    if (e.key === "ArrowLeft" || (e.altKey && e.code === "KeyH")) {
      e.preventDefault();
      setHi((i) => (i - 1 + AGENT_OPTIONS.length) % AGENT_OPTIONS.length);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const sel = AGENT_OPTIONS[Math.min(hi, AGENT_OPTIONS.length - 1)];
      if (sel) {
        handleAgentSwitch(sel.type);
        if (showWorkflow) onToggleWorkflow();
      }
      exitAgentPicker();
      return;
    }
    // ↓/Esc/Tab drop back to the message box. ⌥↑ (chord router) climbs to
    // the project picker; our holder input exits via onBlur when focus moves.
    if (e.key === "ArrowDown" || e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      exitAgentPicker();
    }
  }, [hi, handleAgentSwitch, exitAgentPicker, showWorkflow, onToggleWorkflow, AGENT_OPTIONS]);

  // The compact dropdown's open state; ⌥↓ opens it, ⌥←/→ step the agent.
  const [menuOpen, setMenuOpen] = useState(false);
  const launch = useLaunchModel(storeSession?._id || conversation._id);
  const stepAgent = useCallback((delta: -1 | 1) => {
    if (AGENT_OPTIONS.length === 0) return false;
    const i = Math.max(0, AGENT_OPTIONS.findIndex((a) => a.type === currentAgent));
    handleAgentSwitch(AGENT_OPTIONS[(i + delta + AGENT_OPTIONS.length) % AGENT_OPTIONS.length].type);
    return true;
  }, [AGENT_OPTIONS, currentAgent, handleAgentSwitch]);

  // Hand the imperative surface up to NewSessionView's ⌥-chord router.
  useWatchEffect(() => {
    if (!handleRef) return;
    handleRef.current = compact
      ? { focus: () => { setMenuOpen(true); return true; }, isOpen: () => menuOpen, move: stepAgent }
      : { focus: focusAgentPicker, isOpen: () => picking, move: moveAgentPicker };
  });
  useWatchEffect(() => () => { if (handleRef) handleRef.current = null; }, [handleRef]);

  if (compact) {
    const current = AGENT_OPTIONS.find((a) => a.type === currentAgent)
      ?? AGENT_PICKER_OPTIONS.find((a) => a.convexType === currentAgent);
    const sessionId = storeSession?._id || conversation._id;
    return (
      <>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={FOOT_PICK}>
              <AgentTypeIcon agentType={currentAgent} labeled />
              <span className="contents" title="Agent and model for this session">
                <span className={agentAccent(currentAgent).text}>{current?.label ?? currentAgent}</span>
                {!hosted && launch.cfg && <LaunchModelLabel label={launch.label} noDefault={launch.noDefault} glyph={launch.glyph} />}
                <ChevronDown className="w-3 h-3 opacity-50" />
              </span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="p-0 max-w-[calc(100vw-1rem)]" onCloseAutoFocus={(e) => { e.preventDefault(); restorePickerFocus(null); }}>
            <div className="flex">
              <div className="w-40 shrink-0 p-1">
                <DropdownMenuLabel className="text-mark uppercase tracking-wider text-sol-text-dim">Agent</DropdownMenuLabel>
                {AGENT_OPTIONS.map((a) => (
                  <DropdownMenuItem
                    key={a.type}
                    // Picking an agent keeps the menu open on its models.
                    onSelect={(e) => { e.preventDefault(); handleAgentSwitch(a.type); if (showWorkflow) onToggleWorkflow(); }}
                    className={`gap-2 text-xs ${a.type === currentAgent ? "bg-sol-bg-alt text-sol-text" : ""}`}
                  >
                    <AgentTypeIcon agentType={a.type} labeled className="size-4 modern:size-3.5" />
                    {a.label}
                  </DropdownMenuItem>
                ))}
              </div>
              {!hosted && launch.cfg && (
                <div className="w-64 modern:w-80 p-1 border-l border-sol-border/40 max-h-[60vh] overflow-y-auto">
                  <ModelEffortRows {...launch.rowProps} part="model" />
                </div>
              )}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
        {!hosted && (
          <>
            <LaunchEffortPill conversationId={sessionId} />
            <AgentDefinitionPill conversationId={sessionId} variant="ghost" />
          </>
        )}
      </>
    );
  }

  return (
    <div className="flex flex-col items-center gap-2 px-4 pb-7">
      <div className={`flex flex-wrap items-center justify-center gap-1.5 rounded-lg transition-all ${picking ? "ring-1 ring-sol-cyan/40 bg-sol-cyan/[0.03] p-1.5" : ""}`}>
        {AGENT_OPTIONS.map((a, i) => {
          const isActive = currentAgent === a.type && !showWorkflow;
          const isHi = picking && i === hi;
          return (
            <button
              key={a.type}
              onClick={() => { handleAgentSwitch(a.type); if (showWorkflow) onToggleWorkflow(); }}
              onMouseEnter={() => { if (picking) setHi(i); }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md border whitespace-nowrap transition-all ${
                isHi
                  ? "border-sol-cyan/70 bg-sol-cyan/15 text-sol-cyan ring-1 ring-sol-cyan/50"
                  : isActive
                    ? agentAccent(a.type).chip
                    : "border-sol-border/30 text-sol-text-dim hover:text-sol-text hover:border-sol-border/60"
              }`}
            >
              <AgentTypeIcon agentType={a.type} labeled />
              {a.label}
            </button>
          );
        })}
        {/* The hosted assistant's plan picks its model, and it takes no
            agent definition: nothing to choose past the agent itself. */}
        {!hosted && (
          <>
            <span className="text-sol-border/50 text-xs">|</span>
            <LaunchModelPill conversationId={storeSession?._id || conversation._id} />
            <AgentDefinitionPill conversationId={storeSession?._id || conversation._id} />
          </>
        )}
      </div>

      {picking && (
        <div className="flex items-center gap-2 text-meta font-mono">
          <input
            ref={holderRef}
            readOnly
            value=""
            onKeyDown={handleAgentKeyDown}
            onBlur={() => exitAgentPicker(false)}
            aria-label="choose agent"
            className="w-px bg-transparent outline-none border-0 p-0 caret-transparent"
          />
          <span className="inline-flex items-center gap-2">
            <HintKeys keys={["←", "→"]} label="move" />
            <HintKeys keys={["↵"]} label="select" />
            <HintKeys keys={[ALT_CAP, "↑"]} label="folder" />
            <HintKeys keys={["Esc"]} label="back" />
          </span>
        </div>
      )}

      {showWorkflow && (
        <select
          value={selectedWorkflowId}
          onChange={(e) => onSelectWorkflow(e.target.value)}
          className="w-full max-w-sm px-3 py-1.5 text-xs bg-sol-bg-alt border border-sol-violet/40 rounded-lg text-sol-text focus:outline-none focus:border-sol-violet/70"
        >
          <option value="">Select a workflow...</option>
          {(workflows || []).map((wf) => (
            <option key={wf._id} value={wf._id}>{wf.name}</option>
          ))}
        </select>
      )}
    </div>
  );
}

/**
 * The new-session "null state" pickers — project picker (tabs + isolated-worktree
 * toggle) + agent picker — for a conversation with no messages yet. This is the
 * ONE definition used both by the in-app empty conversation (ConversationView's
 * empty state) and the floating compose popup (ComposeView). The message input
 * stays with each host (the in-app rich MessageInput pinned at the bottom; the
 * popup's lightweight one) since they need very different wiring. Pass
 * `agentControls` to drive workflow selection from the host; omitted, it manages
 * its own local state (the popup case).
 */
// Subtle bucket affordance on the new-session surface: invisible when the user
// has no buckets; otherwise a small pill showing where this session will be
// filed (defaults to the focused bucket chip). Click opens the same palette
// picker the Ctrl+Shift+M chord uses.
function NewSessionBucketPill({ conversation }: { conversation: ConversationData }) {
  const buckets = useInboxStore((st) => st.buckets);
  const bucketAssignments = useInboxStore((st) => st.bucketAssignments);
  // Auto-filing applies only to an INCLUDE label chip — an excluded label must
  // never claim new blanks.
  const activeBucketFilter = useInboxStore((st) => (st.bucketFilterExclude ? null : st.activeBucketFilter));
  const convId = conversation._id;

  const visibleBuckets = useMemo(
    () => (Object.values(buckets) as BucketItem[]).filter((b) => !b.archived_at),
    [buckets],
  );
  const assigned = useMemo(() => {
    const bucketId = convBucketMap(bucketAssignments)[convId];
    return bucketId ? (buckets[bucketId] ?? null) : null;
  }, [bucketAssignments, buckets, convId]);

  // A pre-warmed blank opened while a bucket chip is focused files itself there
  // (the create-time stamp in beginOptimisticSession covers fresh creates; this
  // covers blanks that existed before the filter was set).
  useWatchEffect(() => {
    if (!activeBucketFilter || assigned) return;
    const store = useInboxStore.getState();
    const real = store.getConvexId(convId) ?? convId;
    if (!isConvexId(real)) return;
    if (Object.values(store.bucketAssignments).some((row) => row.conversation_id === real)) return;
    withoutUndo(() => store.assignSessionToBucket(real, activeBucketFilter));
  }, [convId, activeBucketFilter, assigned]);

  if (visibleBuckets.length === 0) return null;

  const openPicker = () => {
    const store = useInboxStore.getState();
    const session = store.sessions[convId];
    if (session) store.openPalette({ targets: [session], targetType: "session", mode: "bucket" });
  };
  const color = assigned ? getLabelColor(assigned.name) : null;
  return (
    <button
      onClick={openPicker}
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-meta leading-4 transition-colors ${
        assigned && color
          ? "border-sol-border/40 bg-sol-bg-alt/40 hover:border-sol-border/70"
          : "border-dashed border-sol-border/50 text-sol-text-dim/60 hover:text-sol-cyan hover:border-sol-cyan/40 hover:bg-sol-cyan/5"
      }`}
      title="Choose a label for this session"
    >
      {assigned && color ? (
        <>
          <span className={`w-1.5 h-1.5 rounded-[2px] ${color.dot}`} />
          <span className={color.text}>{assigned.name}</span>
        </>
      ) : (
        <span>+ label</span>
      )}
    </button>
  );
}

/** The new-session composer's Project switch: on, the session starts a new
 *  project named after its first message and is that project's main session
 *  (session-projects.md SP4). Shown only before the session exists, and not
 *  for one already started inside a project. */
function NewSessionProjectToggle({ conversation }: { conversation: ConversationData }) {
  const id = conversation._id;
  const on = useInboxStore((st) => !!st.sessions[id]?._newProject);
  const inProject = useInboxStore((st) => !!st.sessions[id]?.project_id);
  if (isConvexId(id) || inProject) return null;
  return (
    <ModeSwitch
      on={on}
      accent="cyan"
      label="new project"
      title="Start a project with this session as its main session"
      onClick={() => useInboxStore.getState().setSessionNewProject(id, !on)}
    />
  );
}

/** The new-session composer's foot: the slot NewSessionView fills with the
 *  launch pickers, and attach. The page (ConversationView) and the popup
 *  (ComposeView) both hand it to MessageInput as composerFoot. */
export function NewSessionFoot({ slotRef, dropRef }: {
  slotRef: (el: HTMLElement | null) => void;
  dropRef: React.MutableRefObject<((files: File[]) => void) | null>;
}) {
  return (
    <>
      <div ref={slotRef} className="flex min-w-0 flex-wrap items-center gap-0.5" />
      <span className="ml-auto">
        <ComposerAttachButton dropRef={dropRef} anyFile className="w-7 h-7 rounded-full flex items-center justify-center text-sol-text-dim hover:text-sol-text hover:bg-sol-bg/60 transition-colors" />
      </span>
    </>
  );
}

/** The hosted assistant's intro (AssistantIntro), in place of the developer
 *  pickers. The composer this sits over (ConversationView and ComposeView
 *  both bridge it) takes a starter's request. */
function HostedComposeIntro() {
  const populate = useReviewComposer()?.populate;
  return <AssistantIntro title={LANE_COPY.intro.sheetTitle} onStarter={populate && ((text) => populate(text, { append: true }))} />;
}

/** The start of a priority's orchestrator, in place of the pickers: the server fixes all they would choose (dispatch createSession `orchestrator`). */
function OrchestratorIntro({ priority }: { priority: string }) {
  const t = useT();
  const title = useInboxStore((s) => (lookup(s.priorities, priority) ?? lookup(s.priorityDetails, priority)?.base)?.title as string | undefined);
  return (
    <div data-orchestrator-intro className="flex w-full flex-col gap-1 px-4 pb-12">
      <p className="text-body font-semibold text-sol-text">{t("Orchestrator for {title}", { title: title ?? priority })}</p>
      <p className="text-meta text-sol-text-dim">{t("Only you see it · Claude Opus")}</p>
    </div>
  );
}

export function NewSessionView({ conversation, agentControls, slots, role }: {
  conversation: ConversationData;
  agentControls?: NewSessionAgentControls;
  // The new-session page (ConversationView): the host's composer foot and the
  // space under the composer. Given, the launch pickers render in the foot
  // and the context line below; null while a slot element hasn't mounted
  // yet. Omitted (the compose popup), everything renders here above the
  // host's input.
  slots?: { foot: HTMLElement | null; below: HTMLElement | null };
  // The new-session page's recipient (ComposeRolePicker): picked, the request
  // goes to that role's standing session, which chooses project and agent, so
  // the launch pickers step aside.
  role?: { picked: RoleRecipient | null; onPick: (r: RoleRecipient | null) => void; onDone: () => void };
}) {
  const [localShowWorkflow, setLocalShowWorkflow] = useState(false);
  const [localWorkflowId, setLocalWorkflowId] = useState("");
  const ac: NewSessionAgentControls = agentControls ?? {
    showWorkflow: localShowWorkflow,
    onToggleWorkflow: () => setLocalShowWorkflow((v) => !v),
    selectedWorkflowId: localWorkflowId,
    onSelectWorkflow: setLocalWorkflowId,
    workflows: undefined,
  };
  // The spatial ⌥-chords for the whole surface (useNewSessionChords). Enter
  // inside either picker returns focus to the input.
  const projectsRef = useRef<PickerHandle | null>(null);
  const agentsRef = useRef<PickerHandle | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // A workspace start applied in place (ComposeStartRow) names a machine on
  // the stub; the project picker reads that pick when it mounts, so each
  // start mounts it again.
  const startN = useInboxStore((s) => stubStart(s.sessions[s.resolveLiveSessionId(conversation._id)])._start_n ?? 0);
  // The machine picker's logic lives in ProjectSwitcher (a machine pick scopes
  // the folder list), but it renders down on the Context line — this slot is
  // the portal target StableContextPicker mounts at the end of that line.
  const [machineSlot, setMachineSlot] = useState<HTMLElement | null>(null);
  // Sub-slots inside the host's slots, so the pieces land in a fixed order.
  const [modeSlot, setModeSlot] = useState<HTMLElement | null>(null);
  useNewSessionChords(rootRef, projectsRef, agentsRef);

  // The hosted assistant runs in codecast's backend: no folder, machine,
  // cloud placement or stable context to pick, so only the agent row shows.
  const hosted = isHostedAgentType(useNewSessionAgent(conversation).currentAgent);
  // Where the assistant is the only agent and already chosen, the intro names
  // it, so the agent row has nothing left to offer.
  const onlyHosted = useOnlyHostedAgent();
  const agentRow = !(hosted && onlyHosted);

  const orchestrates = useInboxStore((s) => { const start = s.sessions[s.resolveLiveSessionId(conversation._id)]?._start; return start?.orchestrator ? start.priority ?? null : null; });
  if (orchestrates) return <OrchestratorIntro priority={orchestrates} />;

  const agentSwitcher = (compact: boolean) => (
    <AgentSwitcher
      conversation={conversation}
      showWorkflow={ac.showWorkflow}
      onToggleWorkflow={ac.onToggleWorkflow}
      selectedWorkflowId={ac.selectedWorkflowId}
      onSelectWorkflow={ac.onSelectWorkflow}
      workflows={ac.workflows}
      handleRef={agentsRef}
      compact={compact}
    />
  );
  const contextLine = (className: string) => (
    <ErrorBoundary name="StableContextPicker" level="inline">
      <div className={className}>
        <StableContextPicker
          conversationId={conversation._id}
          trailing={<div ref={setMachineSlot} className="flex-shrink-0 min-w-0" />}
        />
      </div>
    </ErrorBoundary>
  );

  if (slots) {
    // The new-session page: the question and the project chips here, right
    // above the composer; the launch pickers in its foot; the context line,
    // the label and this project's sessions under it.
    return (
      <div ref={rootRef} className="flex flex-col items-center w-full">
        {role && !onlyHosted && (
          <ComposeRolePicker page picked={role.picked} onPick={role.onPick} onDone={role.onDone} className="w-full max-w-3xl px-4 mb-1" />
        )}
        {role?.picked ? null : <>
        {!hosted && <ComposeStartRow conversationId={String(conversation._id)} className="max-w-3xl px-4 mb-2" />}
        {hosted ? <HostedComposeIntro /> : (
          <ErrorBoundary name="ProjectSwitcher" level="inline">
            <ProjectSwitcher key={startN} conversation={conversation} handleRef={projectsRef} machineSlot={machineSlot} headline modeSlot={modeSlot} />
          </ErrorBoundary>
        )}
        {slots.foot && createPortal(
          <>
            {agentRow && agentSwitcher(true)}
            {!hosted && <div ref={setModeSlot} className="contents" />}
            {!hosted && <NewSessionSharing conversationId={String(conversation._id)} />}
            {!hosted && <span className="ml-2 inline-flex"><NewSessionProjectToggle conversation={conversation} /></span>}
            {!hosted && <span className="ml-2 inline-flex"><NewSessionShipSwitch conversation={conversation} /></span>}
            {!hosted && <span className="ml-2 inline-flex"><NewSessionTemporarySwitch conversation={conversation} /></span>}
            {!hosted && <span className="ml-2 inline-flex min-w-0"><NewSessionNoMemorySwitch conversation={conversation} /></span>}
            {!hosted && <span className="ml-2 inline-flex min-w-0"><StartLinkNotice conversationId={String(conversation._id)} /></span>}
          </>,
          slots.foot,
        )}
        {slots.below && !hosted && createPortal(
          <>
            {/* The strip tucked under the composer: which machine, what
                context rides along, and the label. Its tint is opaque, so it
                reads the same over a picture's dark backdrop. */}
            <div className="mx-auto conv-col px-2 sm:px-4">
              <div className="mx-4 flex flex-wrap items-start gap-x-3 gap-y-1 rounded-b-xl border border-t-0 border-sol-border/50 bg-[color-mix(in_srgb,var(--sol-bg-alt)_40%,var(--sol-bg))] px-3 pt-1.5 pb-1.5">
                <div ref={setMachineSlot} className="shrink-0 min-w-0 max-w-full" />
                <ErrorBoundary name="StableContextPicker" level="inline">
                  {/* 10rem is as narrow as the context line gets beside the
                      machine chip; below it the line wraps under the chip. */}
                  <StableContextPicker conversationId={conversation._id} className="flex-[1_1_10rem] min-w-0 pt-1" />
                </ErrorBoundary>
                <NewSessionBucketPill conversation={conversation} />
              </div>
            </div>
          </>,
          slots.below,
        )}
        </>}
      </div>
    );
  }

  // Project picker sits up top; a flex spacer pushes the agent picker down so it
  // pins to the bottom, directly above the message input (the host renders the
  // input right after this view). Needs a full-height parent.
  return (
    <div ref={rootRef} className="flex flex-col items-center w-full flex-1 min-h-0">
      {hosted ? (
        <HostedComposeIntro />
      ) : (
        <>
          <ComposeStartRow conversationId={String(conversation._id)} className="px-4 mb-2" />
          <ErrorBoundary name="ProjectSwitcher" level="inline">
            <ProjectSwitcher key={startN} conversation={conversation} handleRef={projectsRef} machineSlot={machineSlot} />
          </ErrorBoundary>
          <div className="flex-1" />
          <div className="w-full px-4 mb-2 flex items-center"><NewSessionProjectToggle conversation={conversation} /><span className="ml-2 inline-flex"><NewSessionShipSwitch conversation={conversation} /></span><span className="ml-2 inline-flex"><NewSessionTemporarySwitch conversation={conversation} /></span><span className="ml-2 inline-flex min-w-0"><NewSessionNoMemorySwitch conversation={conversation} /></span><span className="ml-2 inline-flex"><NewSessionSharing conversationId={String(conversation._id)} /></span><span className="ml-2 inline-flex min-w-0"><StartLinkNotice conversationId={String(conversation._id)} /></span></div>
          {contextLine("w-full px-4 mb-4")}
        </>
      )}
      {agentRow && agentSwitcher(false)}
    </div>
  );
}

function ConversationSkeleton() {
  return (
    <div className="conv-col mx-auto px-4 py-4 space-y-6 animate-pulse motion-reduce:animate-none">
      <div className="bg-sol-blue/10 border border-sol-blue/30 rounded-lg p-4">
        <div className="flex items-center gap-2 mb-2">
          <div className="w-6 h-6 rounded bg-sol-blue/30" />
          <div className="h-3 w-12 bg-sol-blue/30 rounded" />
          <div className="h-3 w-16 bg-sol-blue/20 rounded" />
        </div>
        <div className="pl-8 space-y-2">
          <div className="h-3 bg-sol-blue/20 rounded w-3/4" />
          <div className="h-3 bg-sol-blue/20 rounded w-1/2" />
        </div>
      </div>

      <div className="space-y-1">
        <div className="flex items-center gap-2 mb-2">
          <div className="w-6 h-6 rounded bg-sol-orange/60" />
          <div className="h-3 w-14 bg-sol-bg-alt rounded" />
          <div className="h-3 w-16 bg-sol-bg-alt rounded" />
        </div>
        <div className="pl-8 space-y-2">
          <div className="h-3 bg-sol-bg-alt rounded w-full" />
          <div className="h-3 bg-sol-bg-alt rounded w-5/6" />
          <div className="h-3 bg-sol-bg-alt rounded w-4/5" />
        </div>
      </div>

      <div className="bg-sol-blue/10 border border-sol-blue/30 rounded-lg p-4">
        <div className="flex items-center gap-2 mb-2">
          <div className="w-6 h-6 rounded bg-sol-blue/30" />
          <div className="h-3 w-12 bg-sol-blue/30 rounded" />
          <div className="h-3 w-16 bg-sol-blue/20 rounded" />
        </div>
        <div className="pl-8">
          <div className="h-3 bg-sol-blue/20 rounded w-2/3" />
        </div>
      </div>

      <div className="space-y-1">
        <div className="flex items-center gap-2 mb-2">
          <div className="w-6 h-6 rounded bg-sol-orange/60" />
          <div className="h-3 w-14 bg-sol-bg-alt rounded" />
          <div className="h-3 w-16 bg-sol-bg-alt rounded" />
        </div>
        <div className="pl-8 space-y-2">
          <div className="h-3 bg-sol-bg-alt rounded w-full" />
          <div className="h-3 bg-sol-bg-alt rounded w-11/12" />
          <div className="h-3 bg-sol-bg-alt rounded w-3/4" />
          <div className="h-3 bg-sol-bg-alt rounded w-5/6" />
        </div>
      </div>
    </div>
  );
}

function GuestJoinCTA() {
  return (
    <div className="bg-sol-bg border-t border-sol-border/30">
      <div className="mx-auto conv-col px-2 sm:px-4 py-3 flex items-center justify-between gap-4">
        <a href="/" className="flex items-center gap-2 text-sol-text-dim text-xs hover:text-sol-text transition-colors">
          <LogoIcon size={20} />
          <span className="font-mono font-bold text-sol-text-muted tracking-tight">codecast</span>
          <span className="opacity-50">|</span>
          <span>AI session sharing</span>
        </a>
        <a
          href="/signup"
          className="text-xs font-medium px-4 py-1.5 rounded-full bg-sol-cyan/15 text-sol-cyan border border-sol-cyan/30 hover:bg-sol-cyan/25 transition-colors whitespace-nowrap"
        >
          Join to message
        </a>
      </div>
    </div>
  );
}

// Isolated component: keeps useConvexAuth() out of ConversationView's render
// scope so auth-context re-renders don't cascade through the tooltip ref chain.
export function NonOwnerMessageInput({ conversation, onForkReply, autoFocusInput, onPopulateInput, renderInput }: {
  conversation: ConversationData;
  onForkReply?: (content: string) => void;
  autoFocusInput?: boolean;
  onPopulateInput?: React.MutableRefObject<((text: string, opts?: { append?: boolean }) => void) | null>;
  /** The session's own input box, for a viewer who may send. */
  renderInput: (box: TeammateBox) => ReactNode;
}) {
  const { isAuthenticated, isLoading } = useConvexAuth();
  if (!isAuthenticated && !isLoading) return <GuestJoinCTA />;
  // Signed in: the session's own box for whoever may send into it, else a
  // small one to co-write, ask for send access, or fork.
  return (
    <CollabComposer
      conversation={conversation}
      onForkReply={onForkReply}
      autoFocusInput={autoFocusInput}
      onPopulateInput={onPopulateInput}
      renderInput={renderInput}
    />
  );
}
