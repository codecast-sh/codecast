// Per-team features. `teams.features` holds only the flags that were set, and
// an absent flag reads as off. A new team is created with every feature marked
// onByDefault stored on (DEFAULT_TEAM_FEATURES); teams older than that keep
// whatever their admins chose. Convex enforces the flag at each feature's access
// chokepoint, the web and mobile hide every surface of an off feature, and the
// daemon-side agent snippets that teach a feature follow the flag on the
// devices of the team's members.
//
// One catalog, so the settings toggle, the server guard, the client gate and
// the snippet fan-out can never disagree about which features exist or which
// snippet belongs to which. PURE isomorphic data — no Node or DOM APIs.

export type TeamFeatureKey = "chat" | "calls" | "org" | "changes" | "agent_faces" | "agent_realtime" | "agent_mute" | "ship" | "line" | "member_spend" | "team_sessions" | "reply_streaming" | "priorities" | "session_owners" | "close_advice" | "priority_classifier" | "voice_speakers" | "composer_suggestions" | "retire_on_live" | "run_incidents" | "work_queue" | "session_recap" | "session_overview";

export interface TeamFeatureDescriptor {
  key: TeamFeatureKey;
  /** Human label on the team settings toggle. */
  name: string;
  /** One line under the toggle: what turning it on gives the team. */
  desc: string;
  /**
   * Agent-feature snippet slugs (see ./snippets) that only make sense while this
   * feature is on. Turning the feature on installs them on every member's
   * devices; turning it off removes them, unless another of the member's teams
   * still has the feature on.
   */
  snippets: string[];
  /**
   * The feature is also seated in the PERSONAL workspace (org roles are hired
   * per team and per person). A personal workspace has no flag row, so it
   * borrows: on when any team the viewer belongs to has it on. Absent = a
   * team-only feature, off in the personal workspace.
   */
  personal?: boolean;
  /**
   * A new team starts with this feature on: createTeam stores it, and the
   * setup flow (components/onboarding) shows it switched on. Features still in
   * development and policy switches stay off until an admin turns them on.
   */
  onByDefault?: boolean;
  /**
   * Still in development, and it spends codecast's vendor accounts. Only staff
   * turn it on; a team that has it on keeps it, and any admin turns it off.
   */
  inDevelopment?: boolean;
  /** A few words for the setup flow's feature list, where the full desc is too long to scan. */
  short: string;
}

export const TEAM_FEATURES: TeamFeatureDescriptor[] = [
  {
    key: "chat",
    name: "Team chat",
    desc: "Channels, DMs and threads for the team; agents can post with cast chat.",
    short: "Channels, DMs and threads, agents included",
    onByDefault: true,
    snippets: ["chat"],
  },
  {
    key: "calls",
    name: "Calls",
    desc: "Huddles from a channel, a session or a teammate, with live transcription.",
    short: "Huddles with live transcripts",
    onByDefault: true,
    snippets: ["calls"],
    personal: true,
  },
  {
    key: "org",
    name: "Org",
    desc: "Agent roles that each own an area of work with a standing session, report to a person, and bring you only the decisions that need you. A Head of People proposes the structure.",
    short: "Agent roles that bring you decisions",
    onByDefault: true,
    snippets: [],
    personal: true,
  },
  {
    key: "line",
    name: "Flows",
    desc: "Changes run through steps your team can see: check, review, decide, ship. A live flow turns problems from your sources into fixes and brings you one card to decide.",
    short: "Every change runs check, review, decide, ship",
    onByDefault: true,
    snippets: [],
    personal: true,
  },
  {
    key: "changes",
    name: "Daily edition",
    desc: "A daily edition of what the team shipped and why, written from commits and team-visible sessions. In development.",
    short: "A daily edition of what the team shipped",
    snippets: [],
  },
  {
    key: "agent_faces",
    name: "Agent faces in calls",
    desc: "An agent added to a call joins it as a face and says its replies out loud. In development.",
    short: "Agents join calls with a face and a voice",
    inDevelopment: true,
    snippets: [],
  },
  {
    key: "agent_realtime",
    name: "Real-time agents in calls",
    desc: "An agent's face hears and sees the call and answers at once, handing deeper work to its session. Needs agent faces. In development.",
    short: "Agents hear the call and answer at once",
    inDevelopment: true,
    snippets: [],
  },
  {
    key: "agent_mute",
    name: "Mute agents in calls",
    desc: "Anyone in a call can mute an agent's voice: it stops talking at once and keeps listening until unmuted. In development.",
    short: "Mute an agent's voice mid-call",
    inDevelopment: true,
    snippets: [],
  },
  {
    key: "ship",
    name: "Ship",
    desc: "A Ship button on sessions with changes, tasks in review and open pull requests: one press commits, opens the PR and shepherds it.",
    short: "One press commits and opens the PR",
    onByDefault: true,
    snippets: [],
    personal: true,
  },
  {
    key: "team_sessions",
    name: "Team sessions",
    desc: "A session the whole team owns: in everyone's inbox, answered by anyone, picked as Team when you start it. In development.",
    short: "Sessions the whole team owns and answers",
    snippets: [],
  },
  {
    key: "session_owners",
    name: "Session owners",
    desc: "Your inbox is the sessions you own. A session's owners are people, one role, or the session it works for; an agent owner answers it until you take it over. In development.",
    short: "Your inbox is the sessions you own",
    // Staff turn it on for a team (after its backfill and count, docs/architecture/session-owners.md).
    inDevelopment: true,
    snippets: [],
    personal: true,
  },
  {
    key: "close_advice",
    name: "Close advice",
    desc: "After Done, the undo bar says when a session you had not seen under Needs You asked you something; also cast advise-close. In development.",
    short: "Whether finishing a session loses anything",
    inDevelopment: true,
    personal: true,
    snippets: [],
  },
  {
    key: "composer_suggestions",
    name: "Suggested replies",
    desc: "Suggested replies start on for every member who has not chosen for themselves; each person can still turn them off in their settings.",
    short: "Suggested replies on for members",
    snippets: [],
    personal: true,
  },
  {
    key: "voice_speakers",
    name: "Voice note speakers",
    desc: "A finished recording is transcribed again with each line on its speaker, teammates who turned on voice recognition are named, and a teammate named by voice can read the recording.",
    short: "Recordings say who spoke each line",
    snippets: [],
    onByDefault: true,
  },
  {
    key: "member_spend",
    name: "Spend visible to all members",
    desc: "Every member sees each teammate's tokens and spend on activity charts; when off, only admins do.",
    short: "Everyone sees each teammate's spend",
    snippets: [],
  },
  {
    key: "reply_streaming",
    name: "Live replies",
    desc: "A Claude Code reply appears paragraph by paragraph while it is written, in sessions codecast starts. In development.",
    short: "Replies appear as they are written",
    inDevelopment: true,
    snippets: [],
    personal: true,
  },
  {
    key: "priorities",
    name: "Priorities",
    desc: "Each person's priorities, inferred from their own sessions, with the steps left on each and how far along it is.",
    short: "What each person is driving at, and how far along",
    inDevelopment: true,
    snippets: [],
    personal: true,
  },
  {
    key: "priority_classifier",
    name: "Priorities: place sessions at once",
    desc: "A session is placed under one of its person's milestones from their first message in it, instead of at the next priorities pass, which may still move it. Needs Priorities on.",
    short: "Sessions placed under a milestone at once",
    inDevelopment: true,
    snippets: [],
    personal: true,
  },
  {
    key: "retire_on_live",
    name: "Retire sessions once live",
    desc: "When a deploy goes live, each finished session whose own change it carries everywhere is retired by its machine. In development.",
    short: "Finished sessions retire once their change is live",
    inDevelopment: true,
    snippets: [],
  },
  {
    key: "run_incidents",
    name: "Shared run incidents",
    desc: "Runs that stop at the same exit open one incident for the responsible change's owner, which blocks their tasks until it is fixed. In development.",
    short: "Runs stopped by one cause share an incident",
    inDevelopment: true,
    snippets: [],
  },
  {
    key: "work_queue",
    name: "Work queue",
    desc: "A new session starts only when one of your machines has memory to spare; otherwise it waits its turn, ordered by its priority. In development.",
    short: "New sessions wait for a machine with room",
    inDevelopment: true,
    snippets: [],
    personal: true,
  },
  {
    key: "session_recap",
    name: "Since you looked",
    desc: "A line marking where you last stopped reading a session, with a collapsible recap under it of what the agent did and what changed since. In development.",
    short: "Recap of what happened since you last looked",
    inDevelopment: true,
    snippets: [],
    personal: true,
  },
  {
    key: "session_overview",
    name: "Session overview",
    desc: "A panel beside each conversation that says what you asked for, how it changed, what came of it and where it stands now. In development.",
    short: "What a session is about and where it stands",
    inDevelopment: true,
    snippets: [],
    personal: true,
  },
];

export const TEAM_FEATURE_KEYS: TeamFeatureKey[] = TEAM_FEATURES.map((f) => f.key);

/** The flags a new team is created with: every feature marked onByDefault, on. */
export const DEFAULT_TEAM_FEATURES: Partial<Record<TeamFeatureKey, boolean>> = Object.fromEntries(
  TEAM_FEATURES.filter((f) => f.onByDefault).map((f) => [f.key, true]),
);

/** The setup features a team has never decided on: what the setup page offers a
 *  team created before new teams started with them on. */
export function undecidedSetupFeatures(team: { features?: TeamFeatures | null } | null | undefined): TeamFeatureDescriptor[] {
  if (!team) return [];
  return TEAM_FEATURES.filter((f) => f.onByDefault && team.features?.[f.key] === undefined);
}

/** The stored shape on a team row: only flags that were ever set. */
export type TeamFeatures = Partial<Record<TeamFeatureKey, boolean>>;

/** Is `key` on for this team? Absent flag, absent team, absent bag: off. */
export function teamFeatureEnabled(
  team: { features?: TeamFeatures | null } | null | undefined,
  key: TeamFeatureKey,
): boolean {
  return team?.features?.[key] === true;
}

/**
 * Is `key` on in a workspace? A team workspace reads its own team's flag. The
 * personal workspace has no flag row: a feature marked `personal` in the
 * catalog borrows from the viewer's teams (on when any has it on), and every
 * other feature is off there. One rule for the web, the CLI and the server,
 * so a person whose teams all have org off sees none of it anywhere.
 */
export function workspaceFeatureEnabled(
  teams: Array<{ _id?: unknown; features?: TeamFeatures | null } | null | undefined>,
  activeTeamId: string | null | undefined,
  key: TeamFeatureKey,
): boolean {
  if (activeTeamId) return teamFeatureEnabled(teams.find((t) => String(t?._id) === String(activeTeamId)), key);
  if (!TEAM_FEATURES.find((f) => f.key === key)?.personal) return false;
  return teams.some((t) => teamFeatureEnabled(t, key));
}

/**
 * A personal setting that a team feature sets the default for (suggested
 * replies): the person's own choice wins, and a person who never chose follows
 * the workspace's flag.
 */
export function personalSettingOn(
  own: boolean | null | undefined,
  teams: Array<{ _id?: unknown; features?: TeamFeatures | null } | null | undefined>,
  activeTeamId: string | null | undefined,
  key: TeamFeatureKey,
): boolean {
  return typeof own === "boolean" ? own : workspaceFeatureEnabled(teams, activeTeamId, key);
}

/**
 * A feature's state in a workspace, for the surfaces that sell it:
 *   on     the feature shows (workspaceFeatureEnabled).
 *   offer  off, and its team never decided: no flag was ever stored. The app
 *          keeps one door open (a sidebar row marked new, a landing, a guide).
 *   off    an admin turned it off, or the workspace cannot have it: nothing.
 * The personal workspace offers a `personal` feature while none of the
 * viewer's teams has it on and at least one never decided.
 */
export type FeatureState = "on" | "offer" | "off";

export function workspaceFeatureState(
  teams: Array<{ _id?: unknown; features?: TeamFeatures | null } | null | undefined>,
  activeTeamId: string | null | undefined,
  key: TeamFeatureKey,
): FeatureState {
  if (workspaceFeatureEnabled(teams, activeTeamId, key)) return "on";
  const undecided = (t: { features?: TeamFeatures | null } | null | undefined) => !!t && t.features?.[key] === undefined;
  if (activeTeamId) return undecided(teams.find((t) => String(t?._id) === String(activeTeamId))) ? "offer" : "off";
  if (!TEAM_FEATURES.find((f) => f.key === key)?.personal) return "off";
  return teams.some(undecided) ? "offer" : "off";
}

/** Every catalog entry that names `snippet` in its snippet list. */
export function teamFeaturesForSnippet(snippet: string): TeamFeatureDescriptor[] {
  return TEAM_FEATURES.filter((f) => f.snippets.includes(snippet));
}

/**
 * Is `snippet` gated behind a team feature, and if so, does at least one of
 * `teams` have that feature on? Ungated snippets are always available.
 */
export function snippetAvailableForTeams(
  snippet: string,
  teams: Array<{ features?: TeamFeatures | null } | null | undefined>,
): boolean {
  const gates = teamFeaturesForSnippet(snippet);
  if (gates.length === 0) return true;
  return gates.some((f) => teams.some((t) => teamFeatureEnabled(t, f.key)));
}
