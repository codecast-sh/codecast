// The new session sheet, one per app (ComposeHost mounts it at the root, and
// lib/compose opens it from any screen). It is prompt first for every agent:
// the box is the session screen's own composer (MessageComposer), so the first
// message can carry images as a reply can, and send starts the session with it.
// The sheet opens with the keyboard down so every choice is in view; agent,
// machine, folder, model and the rest are pre-filled and only need a tap when
// the default is wrong.
import { StyleSheet, TouchableOpacity, View as RNView, ScrollView, Platform } from 'react-native';
import { KeyboardAvoidingView } from '@/components/KeyboardAvoidingView';
import { CoverModal } from '@/components/CoverModal';
import { TextInput, Text as RNText } from '@/components/Themed';
import { Component, useEffect, useState, useRef, useMemo, type ReactNode } from 'react';
import { router as appRouter, useRouter } from 'expo-router';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Theme, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { useInboxStore, type BucketItem, filteredProjectId, filteredProjectPath, inheritedProjectOf, sortLabels } from '@codecast/web/store/inboxStore';
import {
  AGENT_MODEL_CONFIG, AGENT_PICKER_OPTIONS, fromConvexAgentType, isHostedAgentType, toConvexAgentType,
  type AgentClientId, type DeviceClaudeProfileInventory, type DeviceModelInventory,
  poolChoices,
  teamMachines,
  type RoutingPool,
} from '@codecast/shared/contracts';
import { folderTeam } from '@codecast/web/lib/recentProjectPaths';
import { modelInventoryIds, modelRail } from '@codecast/shared/contracts/modelRail';
import { intendedMachineId, projectOfPath, savedDefaultProject } from '@codecast/web/lib/machinePicker';
import { lacksAgent, missingAgentReason } from '@codecast/web/lib/installedAgents';
import { firstServableProject, machineLacksProject, projectPathOnPick, routeFilteredProject, routeProjectPick } from '@codecast/web/lib/sessionMachines';
import { ModelEffortSheet } from '@/components/ModelEffortSheet';
import { modelKeepKeys, useDefaultModelPin, useModelPreference } from '@codecast/web/hooks/useModelPreferences';
import { type ClaudeProfileLooks } from '@codecast/shared/contracts/claudeProfileLook';
import type { AgentProfileLooks } from '@codecast/shared/contracts/agentProfile';
import type { DeviceCodexProfileInventory } from '@codecast/shared/contracts/codexProfile';
import type { DeviceOpencodeProfileInventory } from '@codecast/shared/contracts/opencodeProfile';
import { newSessionMachine } from '@/lib/newSessionMachine';
import { NO_PROFILE, newSessionProfile, type ProfileChoice } from '@/lib/newSessionProfile';
import { OptionSheet } from '@/components/OptionSheet';
import { appAlert, showActionSheet } from '@/lib/popups';
import { SettingsSwitch } from '@/components/settings/SettingsUI';
import { useAgentsByUse, useDefaultAgentType, useOnlyHostedAgent, usePinnedPickerOptions } from '@codecast/web/hooks/usePinnedAgents';
import { startHostedConversation } from '@codecast/web/lib/startHostedConversation';
import { sayIfStartUnlinked } from '@codecast/web/lib/priorityStartLink';
import { StartLinkNotice } from './StartLinkNotice';
import { ContextRowSlot, NewSessionSwitchRows } from './NewSessionSwitchRows';
import { launchSwitchArgs, markedWhenCreated, useLaunchSwitches } from './launchSwitches';
import { LabelPill } from './LabelPill';
import { useProjectLookup } from '@codecast/web/hooks/useProjectLookup';
import { watchSessionCreate } from './watchSessionCreate';
import { shareKeyOf, sharesSummary } from '@/lib/startLinkShare';
import { useStartFolderPath } from '@/hooks/useStartFolderPath';
import { AssistantStart } from '@/components/hosted/AssistantStart';
import { RecentScreenshots } from '@/components/session/RecentScreenshots';
import { folderChipList } from '@/lib/folderSearch';
import { AttachmentStrip } from '@/components/session/AttachmentStrip';
import { MessageComposer, dispatchComposerSend, useComposerImages, IMAGE_ONLY_CONTENT } from '@/components/session/MessageComposer';
import { useComposerField, nativeComposerText } from '@/lib/composerField';
import { GestureHandlerRootView } from '@/lib/gestureHandler';
import { useNewSessionProjects } from '@codecast/web/hooks/useNewSessionProjects';
import { type Device, deviceDisplayName } from '@/components/DevicesSection';
import { AgentGlyph } from '@/components/AgentLogo';
import { mobileCreateErrorMessage } from '@/lib/durableCreatePolicy';
import { PRIORITY_SESSION_MODEL } from '@codecast/shared/contracts/prioritySessionBrief';
import { OrchestratorIntro } from '@/components/session/OrchestratorIntro';
import { awaitSessionLanding, closeCompose, hostedAttachmentRefusal, linkedCreateArgs, openingAgent, useCompose, type ComposeImage, type ComposeTask } from '@/lib/compose';
import { bindComposeStart, bindComposeTask, type SessionStart } from '@codecast/web/store/composeSlice';

// A sheet that throws closes itself rather than taking the app down with it
// (it sits at the root); the next opening mounts a fresh one.
class SheetBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) {
    console.warn('[compose] new session sheet failed', error);
    closeCompose();
  }
  render() { return this.state.failed ? null : this.props.children; }
}

/** Mounted once at the root: the sheet, and where a started session opens.
 *  The session is pushed without a transition while the sheet slides away,
 *  so it is already in place when the sheet clears it. Each opening starts
 *  from the defaults. */
export function ComposeHost() {
  const open = useCompose((s) => s.open);
  const seed = useCompose((s) => s.seed);
  const sharedImages = useCompose((s) => s.images);
  const start = useCompose((s) => s.start);
  const task = useCompose((s) => s.task);
  const opens = useCompose((s) => s.opens);
  const router = useRouter();
  // Nothing until the first opening: each opening mounts a fresh sheet
  // anyway, and a closed one ran every hook and store subscription in it from
  // boot on.
  if (opens === 0) return null;
  return (
    <SheetBoundary key={opens}>
      <NewSessionSheet
        visible={open}
        seed={seed}
        sharedImages={sharedImages}
        start={start}
        task={task}
        onClose={closeCompose}
        onSessionCreated={(conversationId, focus) => {
          // reveal=1: no push animation (app/_layout). focus=1: an empty start
          // opens ready to type.
          awaitSessionLanding();
          router.push(`/session/${conversationId}?reveal=1${focus ? '&focus=1' : ''}` as never);
        }}
      />
    </SheetBoundary>
  );
}

// Per-client accents, matching web's agentAccent chip colors (lib/agentColors) where it
// has one. Tints the selected pill's border/background/label; the logo
// itself is the shared AgentGlyph (web AgentTypeIcon marks and colors).
const agentAccents: Record<AgentClientId, string> = {
  claude: Theme.yellow,
  codex: Theme.green,
  cursor: Theme.violet,
  gemini: Theme.blue,
  opencode: Theme.orange,
  pi: Theme.cyan,
  grok: Theme.text,
  muse: Theme.greenBright,
  antigravity: Theme.violet,
  codecast: Theme.cyan,
};

// Web's MODE_ITEMS (StableContextCards), verbatim: same four stops, same
// wording, so the phone and desktop describe the injection identically. "auto"
// stamps nothing — the machine's own `cast stable` setting decides.
const STABLE_MODES = [
  { key: "auto", label: "Auto", title: "Use this machine's default (cast stable)" },
  { key: "team", label: "Team", title: "Team's recent sessions (14d)" },
  { key: "solo", label: "Solo", title: "Your recent sessions (7d)" },
  { key: "off", label: "Off", title: "Don't inject session history" },
] as const;
type StableModePick = (typeof STABLE_MODES)[number]["key"];

// listDevices reports each machine's model inventory; the shared mobile Device
// shape (DevicesSection) predates the field.
type MachineDevice = Device & { routing_pool?: RoutingPool; model_inventory?: DeviceModelInventory; claude_profiles?: DeviceClaudeProfileInventory; claude_profile_looks?: ClaudeProfileLooks; codex_profiles?: DeviceCodexProfileInventory; opencode_profiles?: DeviceOpencodeProfileInventory; agent_profile_looks?: AgentProfileLooks };

// One launch choice in the sheet's settings card: label left, the current
// value right, tapping opens its picker.
function SettingRow({ label, value, dot, onPress, code }: {
  label: string;
  value: string;
  code?: boolean;
  dot?: string;
  onPress: () => void;
}) {
  const Theme = useTheme();
  return (
    <TouchableOpacity style={modalStyles.settingRow} onPress={onPress} activeOpacity={0.6}>
      <RNText style={modalStyles.settingLabel}>{label}</RNText>
      <RNView style={modalStyles.settingValueWrap}>
        {dot ? <RNView style={[modalStyles.machineDot, { backgroundColor: dot }]} /> : null}
        <RNText style={[modalStyles.settingValue, code && { fontFamily: 'JetBrainsMono-Regular' }]} numberOfLines={1}>{value}</RNText>
      </RNView>
      <FontAwesome name="angle-right" size={16} color={Theme.textMuted0} />
    </TouchableOpacity>
  );
}

function NewSessionSheet({ visible, seed, sharedImages, start, task, onClose, onSessionCreated }: { visible: boolean; seed?: string | null; sharedImages: ComposeImage[]; start?: SessionStart | null; task?: ComposeTask | null; onClose: () => void; onSessionCreated: (conversationId: string, focus: boolean) => void }) {
  const Theme = useTheme();
  // The agent is the viewer's default (lib/defaultAgent: the hosted assistant
  // with no machine) until they pick one here. Where only
  // the hosted assistant can answer, the agent row is not offered at all.
  const defaultAgent = fromConvexAgentType(useDefaultAgentType());
  const onlyHosted = useOnlyHostedAgent();
  const [agentPick, setAgentId] = useState<AgentClientId | null>(null);
  // Most used first, as the agent row, so a shared photo opens on the agent they usually run.
  const defaultOptions = useAgentsByUse(usePinnedPickerOptions(defaultAgent), visible && sharedImages.length > 0);
  // A priority's orchestrator: the server fixes what the pickers choose, so the sheet is its name and the first message.
  const orchestrates = start?.orchestrator ? start.priority ?? null : null;
  const agentId: AgentClientId = orchestrates ? "claude" : onlyHosted ? defaultAgent : agentPick ?? openingAgent(defaultAgent, defaultOptions, sharedImages.length > 0);
  const hosted = isHostedAgentType(agentId);
  // The pinned agents, and always the hosted assistant: the phone has no
  // palette to reach it from, and it is the one agent that needs no machine.
  const pinnedOptions = usePinnedPickerOptions(agentId);
  const pickerOptions = useMemo(
    () => (pinnedOptions.some((o) => o.hosted) ? pinnedOptions : [...pinnedOptions, ...AGENT_PICKER_OPTIONS.filter((o) => o.hosted)]),
    [pinnedOptions],
  );
  // One row, the agents the viewer runs most first, so the usual pick is in
  // view without scrolling.
  const byUse = useAgentsByUse(pickerOptions, visible);
  // An explicit folder pick only; null = untouched, so the field shows the
  // top recent folder from the store on the very first frame.
  const [pathPick, setProjectPath] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Share summary, pressed on the start-link notice so a session started from a priority lands on it: held with the folder and machine it was pressed for (lib/startLinkShare).
  const [sharePressedFor, setSharePressedFor] = useState<string | null>(null);
  // Launch options. Each holds an EXPLICIT pick only — "default"/"auto"/false
  // mean "say nothing and let the agent's or machine's own default win".
  const [model, setModel] = useState("default");
  const [effort, setEffort] = useState("default");
  // Claude Code or Codex on a machine that can start profiles: the profile and its own model id.
  const [profileChoice, setProfileChoice] = useState<ProfileChoice>(NO_PROFILE);
  const [stableMode, setStableMode] = useState<StableModePick>("auto");
  const [isolated, setIsolated] = useState(false);
  const launch = useLaunchSwitches();
  // Tri-state label pick: undefined = untouched (inherit the focused chip's
  // bucket, which beginOptimisticSession stamps on its own); null = explicitly
  // "no label" (defeats the inheritance); string = an explicit bucket.
  const [bucketPick, setBucketPick] = useState<string | null | undefined>(undefined);
  const buckets = useInboxStore((s) => s.buckets);
  const activeBucketFilter = useInboxStore((s) => s.activeBucketFilter);
  const effectiveBucketId = bucketPick === undefined ? (activeBucketFilter ?? null) : bucketPick;
  const [modelSheetVisible, setModelSheetVisible] = useState(false);
  // Every pre-filled choice is one row that opens its own picker sheet, so the
  // common launch (agent + go) fits on one screen.
  const [openSheet, setOpenSheet] = useState<"machine" | "context" | null>(null);
  // The folder search: filters the chip row as it is typed, and a path that
  // names no listed folder is offered as a chip of its own.
  const [folderQuery, setFolderQuery] = useState("");
  // The search is an icon at the head of the chip row until tapped.
  const [folderSearching, setFolderSearching] = useState(false);
  const folderRowRef = useRef<ScrollView>(null);
  const agentRowRef = useRef<ScrollView>(null);
  // The first message. The sheet remounts on every opening (ComposeHost), so
  // the seed is the box's starting text.
  const field = useComposerField(seed ?? '');
  const images = useComposerImages(field.setValue, { files: true });
  // Images the opening came with (shared to the app) start attached; the
  // sheet remounts on every opening, so this runs once for each.
  useEffect(() => { if (sharedImages.length) images.attachImages(sharedImages); }, []);
  // `deviceId`: an explicit pick or where a project pick moved; null lets routing choose.
  const [deviceId, setDeviceId] = useState<string | null>(null);
  // Set when the pick was a pool: `deviceId` is the member it chose, and the session may still go to another one in it.
  const [poolPick, setPoolPick] = useState<RoutingPool | null>(null);
  // Store-fed (StoreSyncBridge mounts useSyncDevices), so the row paints at open.
  const rawDevices = useInboxStore((s) => s.machineRoster) as MachineDevice[];
  // What auto-routing would choose, so the highlighted chip matches where the
  // session actually lands. One ladder with the web picker (machinePicker), fed
  // the folder being typed so a machine holding that checkout wins — the same
  // rung routing uses. The ladder is deterministic (stable tie-breaks), so no
  // feedback loop is needed to pin the highlight against heartbeats.
  // The person's project list across every machine, the one web draws.
  // The person's saved defaults and last hand pick (account-wide, Settings >
  // New sessions) decide before any heuristic; one that cannot serve falls through.
  const ui = {
    defaultDevice: useInboxStore((s) => s.clientState.ui?.default_device ?? null),
    lastPicked: useInboxStore((s) => s.clientState.ui?.last_picked_device_id ?? null),
    defaultProject: useInboxStore((s) => s.clientState.ui?.default_project ?? null),
  };
  const savedProject = savedDefaultProject({ default_project: ui.defaultProject }, rawDevices);
  const recentProjects = useNewSessionProjects({ machines: rawDevices, active: visible });
  const startPath = useStartFolderPath(start);
  // The inbox filtered down to one project opens the sheet on it, web's rule
  // (filteredProjectPath); a folder picked here or the priority's own wins.
  const filterPath = useInboxStore(filteredProjectPath);
  const filterRoute = useMemo(
    () => (pathPick === null && !startPath ? routeFilteredProject(rawDevices, recentProjects, filterPath, { pickedDeviceId: deviceId, defaultDevice: ui.defaultDevice, lastPicked: ui.lastPicked }) : null),
    [pathPick, startPath, rawDevices, recentProjects, filterPath, deviceId, ui.defaultDevice, ui.lastPicked],
  );
  // A filter to a project not loaded yet: until it is known no folder shows, since it would be a guess, and Start waits.
  const filterProjectId = useInboxStore((s) => (pathPick === null && !hosted && !start && !task ? filteredProjectId(s) : null));
  const findingFolder = !useProjectLookup(filterProjectId) && !!filterProjectId;
  // The machine intent names, judged against the folder the person chose or
  // saved.
  const intendedDeviceId = !deviceId && filterRoute?.moved ? filterRoute.deviceId : intendedMachineId(rawDevices, {
    projectPath: (pathPick ?? filterRoute?.path ?? savedProject ?? "").trim() || null,
    defaultDevice: ui.defaultDevice,
    lastPicked: ui.lastPicked,
  });
  const scopedDeviceId = deviceId ?? intendedDeviceId;
  const fittingProject = useMemo(() => firstServableProject(rawDevices, recentProjects, scopedDeviceId), [recentProjects, rawDevices, scopedDeviceId]);
  const projectPath = pathPick ?? startPath ?? filterRoute?.path ?? (findingFolder ? "" : savedProject ?? fittingProject?.path ?? "");
  const shareSummary = sharesSummary(sharePressedFor, projectPath, deviceId);
  const currentProject = useMemo(() => projectOfPath(projectPath, recentProjects), [projectPath, recentProjects]);
  // The folder's team, which decides whose pools and shared machines are offered (web's rule, sessionControls).
  const activeTeam = useInboxStore((s) => s.clientState.ui?.active_team_id ?? null);
  // A folder no project lists has no known team, so it is offered no pool.
  const poolTeam = folderTeam(recentProjects, projectPath);
  const sessionTeam = projectPath ? poolTeam : activeTeam;
  // A pool picked for one team's folder does not follow to another team's, nor does the member it chose.
  const pool = poolPick && poolPick.team === poolTeam ? poolPick : null;
  const pickedId = poolPick && !pool ? null : deviceId;
  const { defaultDeviceId, devices, selectedDevice, selectedDeviceId, targetDeviceId } = useMemo(
    () => newSessionMachine(rawDevices, { picked: pickedId, intended: intendedDeviceId, projectPath, team: sessionTeam, pool: !!pool }),
    [rawDevices, sessionTeam, pickedId, pool, intendedDeviceId, projectPath],
  );
  const pools = useMemo(() => (poolTeam ? poolChoices(teamMachines(rawDevices, poolTeam)) : []), [rawDevices, poolTeam]);

  // Deliver every launch choice to the session the sheet creates. They must ride
  // the CREATE itself, never a follow-up reconfigure: the create's server side
  // already enqueues a start_session at whatever routing chose, so retargeting
  // afterwards races a second spawn against the first — two machines can each
  // claim the same conversation (review finding, pl-224).
  // Only picks that DIFFER from the default are stamped. Undefined lets the
  // default win, which is not the same as pinning it: stamping the machine
  // routing would have chosen anyway short-circuits at rung 1, skipping the rung
  // that prefers whichever online machine actually holds the checkout, and
  // stamping stable_mode "auto" would override the machine's `cast stable`
  // setting. Read at submit time because heartbeats can reorder the devices
  // between the pick and the send.
  const launchStampsForCreate = () => ({
    target_device_id: targetDeviceId,
    ...(pool ? { target_picked: true, target_pool: pool } : {}),
    model: orchestrates ? PRIORITY_SESSION_MODEL : model !== "default" ? model : undefined,
    effort: effort !== "default" ? effort : undefined,
    stable_mode: stableMode !== "auto" ? stableMode : undefined,
    isolated: isolated || undefined,
    ...profileStamps,
  });

  // The label rides the store's post-create marker: _postCreateBucketId is in
  // the sessions/conversations preserveFields whitelist, survives the stub→real
  // rekey, and resumePostCreateBucketIntentFor replays it once the id lands —
  // including for a create that parks offline and resolves much later. (Awaiting
  // the tracked create promise here instead is a race lost by design:
  // trackSessionCreate reaps pendingSessionCreates before any later
  // continuation could read it.) An untouched pill writes nothing — the store
  // already stamped the focused chip's bucket at beginOptimisticSession.
  const stampLabelIntent = (stubId: string) => {
    if (bucketPick === undefined) return;
    const store = useInboxStore.getState();
    for (const table of ["sessions", "conversations"] as const) {
      const row = (store as any)[table][stubId];
      if (!row) continue;
      const next = { ...row };
      if (bucketPick) next._postCreateBucketId = bucketPick;
      else delete next._postCreateBucketId;
      store.syncRecord(table, stubId, next);
    }
  };

  // The session opens under the sheet, and the session screen closes the
  // sheet once it has drawn (lib/compose sessionLanded). `focus` asks the session's composer for the
  // keyboard: only an empty start wants it, a sent first message is there to
  // watch.
  const finishSessionCreate = (conversationId: string, focus: boolean) => {
    setSubmitError(null);
    setAgentId(null);
    setProjectPath("");
    setDeviceId(null);
    setPoolPick(null);
    setModel("default");
    setEffort("default");
    setProfileChoice(NO_PROFILE);
    setStableMode("auto");
    setIsolated(false);
    setBucketPick(undefined);
    setOpenSheet(null);
    setFolderQuery("");
    setFolderSearching(false);
    onSessionCreated(conversationId, focus);
  };

  // Instant start, the same shape as web's compose popup: seed the local stub,
  // fire the create, then open the stub and close the sheet in the same tick.
  // The create's native outbox row is written synchronously before the network
  // call, so nothing here waits on the server. The session screen renders the
  // stub, a first message typed meanwhile queues locally, and the store rekeys
  // stub → real id when the create lands. A create the server refuses surfaces
  // through watchSessionCreate with a retry under the same session_id.
  // The hosted assistant's start: its first message rides the create
  // (startHostedConversation), so the sheet sends the words with it.
  const startHosted = (text: string) => {
    const stubId = startHostedConversation(text);
    stampLabelIntent(stubId);
    finishSessionCreate(stubId, false);
  };

  // The words and images, when there are any, are the session's first
  // message: queued on the stub now and sent once the create has a real id
  // (sendMessageWhenReady), as a message typed into the stub's own composer
  // would be.
  const handleSubmit = () => {
    if (missingAgent) return;
    const text = nativeComposerText(field.inputRef.current as { _lastNativeText?: unknown } | null, field.value).trim();
    const firstImages = images.optimisticImages();
    if (orchestrates && !text && !images.attached) return;
    setSubmitError(null);
    const store = useInboxStore.getState();
    const agent_type = toConvexAgentType(agentId);
    const path = projectPath.trim() || undefined;
    // Bound to this render's picks, so a retry after the sheet has reset still
    // re-sends exactly what the user launched with.
    // A create linked to a priority says so when the server could not put the session on it (web's toast, an alert here).
    const create = (stubId: string, withMemory = false) => {
      const now = useInboxStore.getState();
      const projectId = inheritedProjectOf(now, now.sessions[stubId]);
      const made = sayIfStartUnlinked(store.createSession({
        agent_type,
        project_path: path,
        git_root: path,
        session_id: stubId,
        ...(projectId ? { project_id: projectId } : {}),
        ...launchStampsForCreate(),
        // Linked at creation (lib/compose) to its priority, plan and task, as on web.
        ...linkedCreateArgs(start ?? null, task ?? null),
        ...launchSwitchArgs(launch, shareSummary, withMemory),
      }), start, (message) => appAlert("Not on the priority", message));
      return markedWhenCreated(launch, store, stubId, made);
    };
    let stubId: string;
    try {
      const started = store.beginOptimisticSession({
        agentType: agent_type,
        projectPath: path,
        gitRoot: path,
        deferCreate: true,
        // The one project the inbox is filtered to files the session too, unless it starts on something else.
        inheritFilter: start || task ? undefined : {},
        create,
      });
      stubId = started.stubId;
      // Before materialize, so the marker is on the stub rows before any rekey.
      stampLabelIntent(stubId);
      if (launch.noMemory) store.setStubNoMemory(stubId, true);
      // The stub keeps what the create links, so a heal that re-issues it links the same (web's bindComposeStart).
      if (start) bindComposeStart(store, stubId, start);
      if (task) bindComposeTask(store, stubId, task);
      watchSessionCreate(stubId, started.materialize(), create);
    } catch (error) {
      setSubmitError(mobileCreateErrorMessage("session", error));
      return;
    }
    const content = images.withAttachments(text);
    const empty = !content && firstImages.length === 0;
    if (!empty) dispatchComposerSend(stubId, content || IMAGE_ONLY_CONTENT, firstImages, text);
    finishSessionCreate(stubId, empty);
  };

  // The launch model/effort rail for the selected agent — absent for clients
  // with no model UI (cursor, gemini), which hides the chip entirely.
  const modelCfg = hosted ? undefined : AGENT_MODEL_CONFIG[agentId];
  // An agent the machine lacks cannot start there. The one already chosen stays in view, and Send waits, with the
  // words kept, until the agent or the machine changes.
  const missingAgent = missingAgentReason(selectedDevice, toConvexAgentType(agentId));
  const agentOptions = byUse.filter((a) => a.id === agentId || a.hosted || !lacksAgent(selectedDevice, a.convexType));
  // The picked machine's own heartbeat-reported inventory is the only list that
  // reflects what will actually launch (a dynamic client's namespace is open).
  const inventoryIds = useMemo(() => modelInventoryIds(selectedDevice ? [selectedDevice] : [], agentId), [selectedDevice, agentId]);
  const { pref } = useModelPreference(agentId);
  const { defaultKey } = useDefaultModelPin(agentId);
  const keep = useMemo(() => modelKeepKeys(pref, model, defaultKey), [pref, model, defaultKey]);
  // Default row, featured head, catalog fallback and hidden list: modelRail decides all of it, as on the web.
  const rail = useMemo(
    () => (modelCfg ? modelRail({ agentType: agentId, launch: true, inventory: inventoryIds, pref, keep }) : null),
    [modelCfg, agentId, inventoryIds, pref, keep],
  );
  // What the machine can start decides what shows: a profile it lacks reads as the default account.
  const profile = newSessionProfile(agentId, selectedDevice, profileChoice, selectedDeviceId ?? null);
  const profileStamps = profile?.stamps ?? {};
  const profileScope = profile ? { profiles: profile.profiles, ...profile.pick, onPick: setProfileChoice } : undefined;
  const pickedProfile = profileScope?.profiles.find((p) => p.id === profile?.pick.profile);
  const modelLabel = pickedProfile ? profile?.pick.model ?? pickedProfile.name : rail?.models.find((m) => m.key === (model === "default" && defaultKey ? defaultKey : model))?.label ?? rail?.hidden.find((m) => m.key === model)?.label ?? "Default";

  // Pre-create filing. The pill shows where the session will actually land —
  // the explicit pick when there is one, else the focused chip's bucket the
  // store inherits on its own — so it never reads "+ label" while the create
  // quietly files elsewhere.
  const labels = useMemo(() => sortLabels(buckets), [buckets]);
  const chosenLabel = effectiveBucketId ? buckets[effectiveBucketId] : null;
  const openBucketPicker = () => {
    const clear = () => setBucketPick(null);
    const pick = (b: BucketItem) => setBucketPick(b._id === effectiveBucketId ? null : b._id);
    showActionSheet('Label', [
      ...labels.map((b) => ({ label: b.name, selected: b._id === effectiveBucketId, onPress: () => pick(b) })),
      { label: 'No label', selected: !effectiveBucketId, onPress: clear },
    ]);
  };

  // The folder chips (lib/folderSearch folderChipList).
  const folderName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
  const query = folderQuery.trim().toLowerCase();
  const machineRoots = useMemo(
    () => devices.find((d) => d.device_id === selectedDeviceId)?.local_project_roots ?? [],
    [devices, selectedDeviceId],
  );
  const folderChips = useMemo(
    () => folderChipList(recentProjects, machineRoots, folderQuery, projectPath),
    [recentProjects, machineRoots, folderQuery, projectPath],
  );
  // A listed project moves the machine row to one holding it (routeProjectPick); a typed path stays.
  const pickFolder = (path: string) => {
    const listed = recentProjects.find((p) => p.path === path);
    const route = listed ? routeProjectPick(rawDevices, listed, { selectedDeviceId }) : null;
    if (route?.moved) { setDeviceId(route.deviceId); setPoolPick(null); }
    setProjectPath(route?.path ?? path);
    setFolderQuery("");
    setFolderSearching(false);
    setSubmitError(null);
    folderRowRef.current?.scrollTo({ x: 0, animated: false });
  };

  const stableModeItem = STABLE_MODES.find((m) => m.key === stableMode) ?? STABLE_MODES[0];

  const agentChipsEl = (
    <ScrollView
      ref={agentRowRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={[modalStyles.chipScroller, modalStyles.agentRow]}
      contentContainerStyle={modalStyles.chipRow}
      keyboardShouldPersistTaps="handled"
    >
      {agentOptions.map((a) => {
        const active = agentId === a.id;
        const accent = agentAccents[a.id];
        return (
          <TouchableOpacity
            key={a.id}
            // A less used pick can sit past the edge: its first layout
            // scrolls the row to it.
            onLayout={(e) => { if (active) agentRowRef.current?.scrollTo({ x: Math.max(0, e.nativeEvent.layout.x - Spacing.lg), animated: false }); }}
            style={[modalStyles.agentChip, active && { borderColor: accent + "90", backgroundColor: accent + "1c" }]}
            onPress={() => {
              setSubmitError(null);
              // Re-tapping the active agent must not wipe a model/effort
              // pick; the reset below is for actual switches only (the
              // rails differ per client, so a pick can't carry over).
              if (a.id === agentId) return;
              setAgentId(a.id);
              useInboxStore.getState().updateClientUI({ last_picked_agent: toConvexAgentType(a.id) });
              setModel("default");
              setEffort("default");
              setProfileChoice(NO_PROFILE);
            }}
            activeOpacity={0.7}
          >
            <AgentGlyph agentType={a.id} size={16} />
            <RNText style={[modalStyles.agentChipText, active && { color: accent, fontWeight: "700" }]} numberOfLines={1}>
              {a.label}
            </RNText>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );

  return (
    <CoverModal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      {/* An Android Modal renders outside the app's root view, so the
          composer's gesture-handler send button needs a root of its own. */}
      <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardAvoidingView style={modalStyles.container} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        {/* The sheet closes by swiping down. */}
        <RNView style={modalStyles.grabber} />

        <ScrollView style={modalStyles.body} contentContainerStyle={modalStyles.bodyContent} keyboardShouldPersistTaps="handled">
          {/* The hosted assistant needs no machine, folder, model or context:
              its sheet is the first ask. */}
          {hosted ? (
            <RNView style={{ marginTop: onlyHosted ? Spacing.sm : Spacing.lg }}>
              {onlyHosted ? null : agentChipsEl}
              <AssistantStart
                key={seed ?? ''}
                seed={seed}
                onStart={startHosted}
                attachments={<AttachmentStrip images={images} />}
                refusal={hostedAttachmentRefusal(images)}
                // The sheet is a native modal: close it first, so the Plan
                // page opens in front rather than under it.
                onOpenPlan={() => { onClose(); appRouter.push('/settings/plan' as never); }}
              />
            </RNView>
          ) : (<>
          {orchestrates ? <OrchestratorIntro priority={orchestrates} /> : null}
          <RNView style={modalStyles.prompt}>
            {/* Starting a session needs no words: send is live unless a file is still uploading. An orchestrator starts with its first message. */}
            <MessageComposer
              field={field}
              images={images}
              placeholder={orchestrates ? "What should it take on first?" : `Ask ${agentOptions.find((a) => a.id === agentId)?.label ?? 'the agent'}`}
              canSend={!images.attaching && !missingAgent && !findingFolder && (!orchestrates || !!field.value.trim() || images.attached)}
              onSend={images.attaching || missingAgent || findingFolder ? () => {} : handleSubmit}
              cardStyle={modalStyles.promptCard}
              inputStyle={modalStyles.promptInput}
            />
          </RNView>
          {/* The viewer's pinned agents (users.pinned_agents, registry order)
              with the hosted assistant among them, wrapped so every one is in
              view. It stays when the assistant is picked, so the pick can be
              undone. */}
          {onlyHosted || orchestrates ? null : agentChipsEl}
          {missingAgent ? <RNText style={modalStyles.errorText}>{missingAgent}</RNText> : null}
          {orchestrates ? null : (<>
          {folderSearching ? (
            <RNView style={modalStyles.folderSearch}>
              <FontAwesome name="search" size={13} color={Theme.textMuted0} />
              <TextInput
                style={modalStyles.folderInput}
                value={folderQuery}
                onChangeText={setFolderQuery}
                placeholder="Search folders or paste a path"
                placeholderTextColor={Theme.textMuted0}
                autoFocus
                autoCorrect={false}
                autoCapitalize="none"
                returnKeyType="done"
                onSubmitEditing={() => { if (folderChips[0]) pickFolder(folderChips[0].path); }}
              />
              <TouchableOpacity
                onPress={() => { setFolderQuery(""); setFolderSearching(false); }}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                accessibilityLabel="Close folder search"
              >
                <FontAwesome name="times-circle" size={15} color={Theme.textMuted0} />
              </TouchableOpacity>
            </RNView>
          ) : null}
          {folderChips.length > 0 || !folderSearching ? (
            <ScrollView
              ref={folderRowRef}
              horizontal
              style={modalStyles.chipScroller}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={modalStyles.chipRow}
              keyboardShouldPersistTaps="handled"
            >
              {folderSearching ? null : (
                <TouchableOpacity
                  style={modalStyles.folderChip}
                  onPress={() => setFolderSearching(true)}
                  activeOpacity={0.7}
                  accessibilityLabel="Search folders or paste a path"
                >
                  <FontAwesome name="search" size={12} color={Theme.textMuted0} />
                </TouchableOpacity>
              )}
              {folderChips.map((c) => {
                const active = !c.custom && c.path === projectPath;
                return (
                  <TouchableOpacity
                    key={c.path}
                    style={[
                      modalStyles.folderChip,
                      c.custom && modalStyles.folderChipCustom,
                      c.dim && !active && modalStyles.dim,
                      active && modalStyles.folderChipActive,
                    ]}
                    onPress={() => pickFolder(c.path)}
                    activeOpacity={0.7}
                  >
                    <FontAwesome name={c.custom ? "folder-open-o" : "folder-o"} size={12} color={active || c.custom ? Theme.cyan : Theme.textMuted0} />
                    <RNText style={[modalStyles.folderChipText, (active || c.custom) && { color: Theme.cyan }, active && { fontWeight: "700" }]} numberOfLines={1}>
                      {c.label}
                    </RNText>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          ) : (
            <RNText style={modalStyles.hintText}>
              {query ? `No folders match "${folderQuery.trim()}"` : "No recent folders. Paste a path to start in one."}
            </RNText>
          )}

          {findingFolder ? <RNText style={modalStyles.hintText}>Finding the project's folder. You can also pick one.</RNText> : null}

          {/* The rest folds into one card: a row per choice, each opening its
              own picker. The machine row shows even with one machine, so where
              the session runs is always in view. */}
          <RNView style={modalStyles.card}>
            {devices.length > 0 && (
              <SettingRow
                label="Machine"
                value={pool ? pool.name : selectedDevice ? deviceDisplayName(selectedDevice) : "Auto"}
                dot={selectedDevice ? (selectedDevice.online ? Theme.green : Theme.textMuted0) : undefined}
                onPress={() => setOpenSheet("machine")} code={!!selectedDevice}
              />
            )}
            {rail && (
              <SettingRow
                label="Model"
                value={effort === "default" ? modelLabel : `${modelLabel} · ${effort}`}
                onPress={() => setModelSheetVisible(true)}
              />
            )}
            <ContextRowSlot launch={launch}><SettingRow label="Context" value={stableModeItem.label} onPress={() => setOpenSheet("context")} /></ContextRowSlot>
            <RNView style={modalStyles.settingRow}>
              <RNText style={modalStyles.settingLabel}>Isolated worktree</RNText>
              <RNView style={modalStyles.switchSlot}>
                <SettingsSwitch value={isolated} onValueChange={setIsolated} />
              </RNView>
            </RNView>
            <NewSessionSwitchRows launch={launch} agentType={toConvexAgentType(agentId)} deviceId={targetDeviceId} />
          </RNView>
          </>)}
          {/* Today's screenshots, offered under the choices so they never
              read as already attached to the prompt. */}
          <RecentScreenshots
            attachedUris={images.selectedImages.map((img) => img.uri)}
            onAttach={(shot) => images.attachImages([shot])}
          />
          </>)}

          {labels.length > 0 && !orchestrates && <LabelPill label={chosenLabel} empty={hosted ? 'Add a label' : '+ label'} onPress={openBucketPicker} />}

          {start?.priority && !hosted && !orchestrates && !launch.temporary ? (
            <StartLinkNotice priority={start.priority} path={projectPath.trim()} shared={shareSummary} onShare={(on) => setSharePressedFor(on ? shareKeyOf(projectPath, deviceId) : null)} />
          ) : null}

          {submitError ? (
            <RNText style={modalStyles.errorText}>{submitError}</RNText>
          ) : null}
        </ScrollView>

        {rail && (
          <ModelEffortSheet
            visible={modelSheetVisible}
            onClose={() => setModelSheetVisible(false)}
            models={rail.models}
            hidden={rail.hidden}
            agentType={agentId}
            efforts={rail.efforts}
            modelKey={model}
            effortKey={effort === "default" ? null : effort}
            profileScope={profileScope}
            onSelect={(sel) => {
              if (sel.model !== undefined) setModel(sel.model);
              if (sel.effort !== undefined) setEffort(sel.effort);
            }}
          />
        )}
        <OptionSheet
          visible={openSheet === "machine"}
          onClose={() => setOpenSheet(null)}
          title="Machine"
          options={[...pools.map((p) => ({
            key: `pool:${p.key}`,
            label: p.name,
            hint: `${p.members.length} machine${p.members.length === 1 ? "" : "s"}`,
            dim: false,
            leading: <RNView style={[modalStyles.machineDot, { backgroundColor: p.members.some((d) => d.online) ? Theme.green : Theme.textMuted0 }]} />,
          })), ...devices.map((d) => ({
            key: d.device_id,
            label: deviceDisplayName(d),
            hint: machineLacksProject(d, currentProject) ? `No ${folderName(currentProject!.path)}` : d.online ? undefined : "Offline",
            dim: !d.online,
            leading: <RNView style={[modalStyles.machineDot, { backgroundColor: d.online ? Theme.green : Theme.textMuted0 }]} />,
          }))]}
          selectedKey={pool ? `pool:${JSON.stringify([pool.team, pool.name])}` : selectedDeviceId ?? null}
          onSelect={(key) => {
            const inPool = pools.find((p) => `pool:${p.key}` === key)?.pick();
            const id = inPool?.device_id ?? key;
            setPoolPick(inPool?.routing_pool ?? null);
            setDeviceId(id === defaultDeviceId && !inPool ? null : id);
            // "Last used" for the next new session, on every device.
            useInboxStore.getState().updateClientUI({ last_picked_device_id: id });
            const picked = devices.find((d) => d.device_id === id);
            if (picked && currentProject && !inPool) setProjectPath(projectPathOnPick(picked, currentProject));
            setSubmitError(null);
          }}
        />
        <OptionSheet
          visible={openSheet === "context"}
          onClose={() => setOpenSheet(null)}
          title="Context"
          options={STABLE_MODES.map((m) => ({ key: m.key, label: m.label, hint: m.title }))}
          selectedKey={stableMode}
          onSelect={(k) => setStableMode(k as StableModePick)}
        />
      </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </CoverModal>
  );
}

const modalStyles = themedStyles((Theme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: Theme.bg },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3, marginTop: 8, marginBottom: Spacing.sm, backgroundColor: Theme.borderLight },
  body: { flex: 1, paddingHorizontal: Spacing.lg, paddingTop: Spacing.md },
  bodyContent: { paddingBottom: Spacing.lg },
  prompt: { marginTop: Spacing.sm, marginBottom: Spacing.md },
  promptCard: { marginLeft: 0, marginRight: 0, marginTop: 0 },
  promptInput: { minHeight: 72 },
  agentRow: { marginBottom: Spacing.md },
  // Chip rows scroll edge to edge, past the sheet's side padding.
  chipScroller: { marginHorizontal: -Spacing.lg, flexGrow: 0 },
  chipRow: { flexDirection: "row", gap: 8, paddingHorizontal: Spacing.lg },
  folderSearch: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginBottom: 10,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: Theme.bgAlt,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  folderInput: { fontFamily: 'JetBrainsMono-Regular', flex: 1, fontSize: 14, paddingVertical: 10, color: Theme.text },
  folderChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Theme.borderLight,
    maxWidth: 220,
  },
  folderChipActive: { borderColor: Theme.cyan + "99", backgroundColor: Theme.cyan + "18" },
  folderChipCustom: { borderStyle: "dashed", borderColor: Theme.cyan + "66" },
  folderChipText: { fontFamily: 'JetBrainsMono-Regular', fontSize: 13, color: Theme.textMuted, fontWeight: "500", flexShrink: 1 },
  dim: { opacity: 0.55 },
  hintText: { fontSize: 12, color: Theme.textMuted0, lineHeight: 16 },
  agentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bgAlt + "55",
  },
  agentChipText: { fontSize: 13, fontWeight: "500", color: Theme.textMuted },
  // The launch choices as one grouped card, iOS-settings style.
  card: {
    marginTop: Spacing.lg,
    borderRadius: 12,
    backgroundColor: Theme.bgAlt,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    overflow: "hidden",
  },
  settingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 48,
    paddingHorizontal: Spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.borderLight,
  },
  settingRowLast: { borderBottomWidth: 0, justifyContent: "space-between" },
  switchSlot: { height: 48, justifyContent: "center" },
  settingLabel: { fontSize: 14, color: Theme.textMuted, fontWeight: "500" },
  settingValueWrap: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6, minWidth: 0 },
  settingValue: { fontSize: 14, color: Theme.text, fontWeight: "600", flexShrink: 1 },
  machineDot: { width: 7, height: 7, borderRadius: 4 },
  errorText: {
    color: Theme.red,
    fontSize: 13,
    lineHeight: 18,
    marginTop: Spacing.md,
  },
}));