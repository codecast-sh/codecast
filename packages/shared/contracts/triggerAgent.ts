// What each local agent client can do in a trigger run, as data, and the one refusal every door reads
// (`cast trigger add`/`update`, the backend's writers, the scheduler at launch). A run starts headless
// with no person at it, so a client that cannot honor a choice must say so when the trigger is armed,
// never fail at 3 am. PURE isomorphic data: no Node or DOM APIs.
import type { LocalAgentClientId } from "./agentClients";
import { isCodexProfileId } from "./codexProfile";
import { isOpencodeProfileId } from "./opencodeProfile";

export interface TriggerClientSupport {
  /** A read-only run (`--safe`) is fenced: write tools removed, state-changing commands denied. */
  readOnlyFence: boolean;
  /** A saved Claude account (`--account`) can carry the run. */
  account: boolean;
  /** A provider profile (`--profile`) can carry the run: a Claude provider profile or an OpenCode profile, which the run's
   *  launch puts the client under, or a Codex profile, whose run starts as a thread in the profile's own app-server. */
  profile: boolean;
  /** The run's session id is assigned before it starts, so it links to the trigger from its first second,
   *  `cast send` from inside it names a session, and a run parked at a usage limit resumes it. */
  sessionIdUpFront: boolean;
  /** A definition's tool allowlist and denylist (`--as`) reach the client. */
  definitionTools: boolean;
  /** A definition's prompt (`--as`) reaches the client's system prompt (claude, pi: its own flag, grok: --rules). */
  definitionPrompt: boolean;
}

const NONE: TriggerClientSupport = {
  readOnlyFence: false, account: false, profile: false, sessionIdUpFront: false, definitionTools: false, definitionPrompt: false,
};

export const TRIGGER_CLIENT_SUPPORT: Record<LocalAgentClientId, TriggerClientSupport> = {
  claude: { readOnlyFence: true, account: true, profile: true, sessionIdUpFront: true, definitionTools: true, definitionPrompt: true },
  codex: { ...NONE, profile: true },
  cursor: NONE,
  gemini: NONE,
  opencode: { ...NONE, profile: true },
  pi: { ...NONE, definitionTools: true, definitionPrompt: true },
  grok: { ...NONE, definitionPrompt: true },
  muse: NONE,
  antigravity: NONE,
};

/** Clients a run can start. `claude_code` and `cowork` are the stored spellings of claude. */
const ALIASES: Record<string, LocalAgentClientId> = { claude_code: "claude", cowork: "claude" };

/** The client a trigger's `agent_type` names, or null for a value that names none. An unset one is claude, as the
 *  scheduler has always read it. Case, surrounding spaces and the `claude-code` spelling do not matter: `add` took the
 *  value as typed, so a stored "Claude-Code" is claude. */
export function triggerClientOf(agentType: string | null | undefined): LocalAgentClientId | null {
  const raw = (agentType ?? "").trim().toLowerCase();
  if (raw === "") return "claude";
  const key = ALIASES[raw] ?? ALIASES[raw.replace(/-/g, "_")] ?? raw;
  return Object.prototype.hasOwnProperty.call(TRIGGER_CLIENT_SUPPORT, key) ? (key as LocalAgentClientId) : null;
}

export const triggerClientNames = (): string[] => Object.keys(TRIGGER_CLIENT_SUPPORT);

/** The kinds of profile a trigger can name, each the field of one client on the row. `--profile` is one flag: which kind
 *  it sets follows the client the trigger runs. Claude and OpenCode runs launch under theirs. A Codex profile runs only in
 *  its own Codex app-server, so a Codex run under one is a thread there, never a terminal pane, which would start codex on
 *  the machine's own login. */
export type TriggerProfileKind = "claude" | "codex" | "opencode";
export const TRIGGER_PROFILE_FIELD = { claude: "claude_profile", codex: "codex_profile", opencode: "opencode_profile" } as const;
export type TriggerProfileField = (typeof TRIGGER_PROFILE_FIELD)[TriggerProfileKind];
export const TRIGGER_PROFILE_FIELDS: readonly TriggerProfileField[] = Object.values(TRIGGER_PROFILE_FIELD);
const PROFILE_KINDS: readonly string[] = Object.keys(TRIGGER_PROFILE_FIELD);
const PROFILE_KIND_NAME: Record<TriggerProfileKind, string> = { claude: "Claude provider", codex: "Codex", opencode: "OpenCode" };

/** Every pin a trigger row can hold: an account, or one profile. */
export interface TriggerPins {
  cc_account?: string | null;
  claude_profile?: string | null;
  codex_profile?: string | null;
  opencode_profile?: string | null;
}

/** The kind of profile a client takes, or undefined for a client with no profiles. */
export const triggerProfileKindOf = (client: LocalAgentClientId | null): TriggerProfileKind | undefined => (client && PROFILE_KINDS.includes(client) ? (client as TriggerProfileKind) : undefined);

/** The field `--profile` sets on a trigger that runs this agent (`agent_type` as stored or typed, after the definition's
 *  client is applied). A client with no profiles gets claude's, so the refusal says what a profile is for. */
export const triggerProfileFieldOf = (agentType: string | null | undefined): TriggerProfileField => TRIGGER_PROFILE_FIELD[triggerProfileKindOf(triggerClientOf(agentType)) ?? "claude"];

/** The profiles a row holds, in the order claude, codex, opencode. */
export const triggerProfilesOf = (t: TriggerPins): { kind: TriggerProfileKind; field: TriggerProfileField; id: string }[] =>
  (Object.keys(TRIGGER_PROFILE_FIELD) as TriggerProfileKind[]).flatMap((kind) => {
    const id = t[TRIGGER_PROFILE_FIELD[kind]];
    return id ? [{ kind, field: TRIGGER_PROFILE_FIELD[kind], id }] : [];
  });

/** Whether a row holds any pin: an account or a profile of any kind. */
export const triggerHasPin = (t: TriggerPins): boolean => !!t.cc_account || triggerProfilesOf(t).length > 0;

/** Whether a row holds a profile an older daemon (one that knows the Claude pins only) would ignore: it would start the
 *  run on the machine's own login. */
export const triggerHasNewProfile = (t: TriggerPins): boolean => !!t.codex_profile || !!t.opencode_profile;

/** Whether a run on this client needs a daemon that knows the client table and the pins: Claude and Codex are
 *  what every daemon launches. */
export function triggerNeedsNewDaemon(task: { agent_type?: string | null } & TriggerPins): boolean {
  const client = triggerClientOf(task.agent_type);
  return triggerHasPin(task) || (client !== null && client !== "claude" && client !== "codex");
}

/** Whether a trigger's runs are turns of a session that is already there (bound with --for, a role's seat, a project's main
 *  session). They use the account and profile that session runs on, so there is no pin to pick. */
export function triggerRunsInSession(t: { originating_conversation_id?: unknown; role_id?: unknown; project_id?: unknown; project_spawn?: boolean | null }): boolean {
  return !!t.originating_conversation_id || !!t.role_id || (!!t.project_id && !t.project_spawn);
}

export interface TriggerAgentChoice extends TriggerPins {
  agent_type?: string | null;
  /** "propose" is read-only. */
  mode?: string | null;
  /** The trigger already exists. Only one stored run keeps going unfenced: a row that ITSELF stores the agent as exactly
   *  `codex` (`storedAgent`, as the row holds it: not `Codex`, which ran as claude and was fenced, and not a client a
   *  definition names) whose `mode` is propose, so it was read-only when it was armed and has always run without the
   *  fence. A definition that is read-only or limits tools, and every other spelling, is refused: nothing records that
   *  the definition said so when the trigger was armed, and a fence the client cannot hold is never dropped on a guess. */
  existing?: boolean;
  /** The `agent_type` the row stores, untouched: `agent_type` above is the client the run lands on (a definition may
   *  name it), which says nothing about what the row was armed with. */
  storedAgent?: string | null;
  /** The `--as` definition the run launches as: what it limits (read-only, a tool list) must hold on the client it
   *  runs on, or the run does not start. */
  definition?: TriggerDefinitionLimits | null;
}

/** What a definition says about the run that a client either enforces or cannot honor. */
export interface TriggerDefinitionLimits {
  name?: string;
  mode?: string | null;
  tools?: readonly string[] | null;
  disallowed_tools?: readonly string[] | null;
  subagents?: readonly unknown[] | null;
}

const ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/i;

/** What is wrong with a choice, as a kind each surface words itself. `cli` is the sentence for the command line (it
 *  names `--account`, `cast accounts ls`); `plain` is the same thing for an app, naming no flag or command. */
export type TriggerRefusalKind =
  | "unknown_agent" | "two_pins" | "account_client" | "account_name" | "profile_client" | "profile_name"
  | "read_only_client" | "definition_read_only" | "tools_client" | "denylist_client";
export interface TriggerRefusal { kind: TriggerRefusalKind; cli: string; plain: string }

/** Why this choice cannot run, as a kind and both wordings, or null. */
export function triggerRefusalOf(choice: TriggerAgentChoice): TriggerRefusal | null {
  const client = triggerClientOf(choice.agent_type);
  if (!client) {
    const list = triggerClientNames().join(", ");
    return { kind: "unknown_agent", cli: `Unknown agent "${choice.agent_type}". Use one of: ${list}`, plain: `"${choice.agent_type}" is not an agent a trigger can run. Use one of: ${list}` };
  }
  const support = TRIGGER_CLIENT_SUPPORT[client];
  const profiles = triggerProfilesOf(choice);
  if (choice.cc_account && profiles.length) {
    return {
      kind: "two_pins",
      cli: "A Claude account and a provider profile are two ways to pick who runs it: pass one of --account and --profile",
      plain: "A Claude account and a provider profile are two ways to pick who runs it. Keep one",
    };
  }
  if (profiles.length > 1) {
    return {
      kind: "two_pins",
      cli: 'A trigger runs under one profile, and this one holds profiles of two clients: clear the one that does not match the agent with --profile "", or set the right one',
      plain: "A trigger runs under one profile, and this one holds profiles of two agents. Keep the one that matches the agent",
    };
  }
  if (choice.cc_account) {
    if (!support.account) return { kind: "account_client", cli: `${client} runs take no Claude account: --account is for claude runs`, plain: `${client} runs take no Claude account. Remove the account, or run it as claude` };
    if (!ACCOUNT_NAME_RE.test(choice.cc_account)) return { kind: "account_name", cli: `"${choice.cc_account}" is not an account name: see cast accounts ls`, plain: `"${choice.cc_account}" is not an account name` };
  }
  const profile = profiles[0];
  if (profile) {
    const name = PROFILE_KIND_NAME[profile.kind];
    if (triggerProfileKindOf(client) !== profile.kind) {
      // The profile of another client stays on the row when only the agent changes: say what to do with it.
      const instead = TRIGGER_CLIENT_SUPPORT[profile.kind as LocalAgentClientId].profile ? `, or run it as ${profile.kind}` : "";
      return {
        kind: "profile_client",
        cli: `${client} runs take no ${name} profile: it is for ${profile.kind} runs. Remove it with --profile ""${instead}`,
        plain: `${client} runs take no ${name} profile. Remove the profile${instead}`,
      };
    }
    const ok = profile.kind === "claude" ? /^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile.id) : profile.kind === "codex" ? isCodexProfileId(profile.id) : isOpencodeProfileId(profile.id);
    if (!ok) return { kind: "profile_name", cli: `"${profile.id}" is not a profile id${profile.kind === "opencode" ? ": see cast opencode profile list" : ""}`, plain: `"${profile.id}" is not a profile id` };
  }
  const def = choice.definition;
  const defName = def?.name ? ` "${def.name}"` : "";
  const defReadOnly = def?.mode === "propose";
  const readOnly = choice.mode === "propose" || defReadOnly;
  // A row armed read-only keeps its old unfenced run only while it has no Codex profile: a profile is a new way to run it, with
  // full access like every Codex run, so the read-only refusal applies to it as to any new choice.
  const legacyCodex = choice.existing === true && choice.storedAgent === "codex" && choice.mode === "propose" && !defReadOnly && !choice.codex_profile;
  if (readOnly && !support.readOnlyFence && !legacyCodex) {
    return defReadOnly
      ? {
          kind: "definition_read_only",
          cli: `${client} runs cannot be fenced read-only (the tool fence is claude's) and the definition${defName} is read-only: run it as claude, or set the definition's mode to apply`,
          plain: `${client} runs cannot be read-only and the definition${defName} is read-only. Run it as claude, or set the definition to apply`,
        }
      : {
          kind: "read_only_client",
          cli: `${client} runs cannot be fenced read-only (the tool fence is claude's): turn read-only off, or run it as claude`,
          plain: `${client} runs cannot be read-only. Turn read-only off, or run it as claude`,
        };
  }
  // A tool list is a limit on what the run may do, so a client that cannot hold it does not run it unlimited.
  if (def?.tools?.length && !support.definitionTools) {
    return {
      kind: "tools_client",
      cli: `${client} takes no tool allowlist, so the limits of the definition${defName} cannot hold: only pi enforces an allowlist (on claude the allowed tools only pre-approve, they do not limit), so run it as pi, or drop the definition's tools`,
      plain: `${client} takes no tool allowlist, so the limits of the definition${defName} cannot hold. Run it as pi, or drop the definition's tools`,
    };
  }
  if (def?.disallowed_tools?.length && !support.readOnlyFence) {
    return {
      kind: "denylist_client",
      cli: `${client} takes no tool denylist, so the limits of the definition${defName} cannot hold: run it as claude, or drop its disallowed tools`,
      plain: `${client} takes no tool denylist, so the limits of the definition${defName} cannot hold. Run it as claude, or drop its disallowed tools`,
    };
  }
  return null;
}

/** Why this choice cannot run, or null. The sentence names the client and what to change, in the command line's words. */
export function triggerAgentRefusal(choice: TriggerAgentChoice): string | null {
  return triggerRefusalOf(choice)?.cli ?? null;
}

/** What a client cannot do in a run that is still allowed: each is said at `trigger add`, in the words of what the
 *  person asked for. */
export function triggerAgentNotes(choice: { agent_type?: string | null; agent_definition?: string | null; definition?: TriggerDefinitionLimits | null }): string[] {
  const client = triggerClientOf(choice.agent_type);
  if (!client) return [];
  const support = TRIGGER_CLIENT_SUPPORT[client];
  const notes: string[] = [];
  if (!support.sessionIdUpFront) {
    notes.push(`the ${client} run is linked to this trigger once its session syncs, and one parked at a usage limit starts over at its next firing instead of resuming`);
  }
  if (choice.agent_definition) {
    if (choice.definition?.subagents?.length && client !== "claude") notes.push(`${client} cannot start the definition's helpers, so they do not apply`);
    if (client === "claude" && choice.definition?.tools?.length) notes.push("claude takes the definition's allowed tools as pre-approved, not as a limit: the run can still use other tools");
    if (!support.definitionPrompt) notes.push(`${client} has no system prompt flag, so the definition's prompt does not apply`);
  }
  return notes;
}

/** The pin a trigger's runs launch on, as a short phrase: "account work", "profile claude-go", or undefined. */
export function triggerPinLabel(t: TriggerPins): string | undefined {
  const profile = triggerProfilesOf(t)[0];
  return t.cc_account ? `account ${t.cc_account}` : profile ? `profile ${profile.id}` : undefined;
}

/** The agent a trigger's spawned runs start, for a row or a line: the client and its model, the definition that
 *  picks it when the trigger names none, and the pin. "claude/default", "opencode/default", "as scout/default". */
export function triggerAgentLabel(t: { agent_type?: string | null; model?: string | null; agent_definition?: string | null } & TriggerPins, opts: { pin?: boolean } = {}): string {
  // A hosted row (agent_type "codecast") has no local client, model or pin: its type is the whole label.
  if (t.agent_type && triggerClientOf(t.agent_type) === null) return t.agent_type;
  const agent = t.agent_type || (t.agent_definition ? `as ${t.agent_definition}` : "claude");
  const pin = opts.pin === false ? undefined : triggerPinLabel(t); // a surface that names the pin on a line of its own leaves it out here
  return `${agent}/${t.model || "default"}${pin ? ` (${pin})` : ""}`;
}

/** The id of the message that continues a parked Codex thread: it names the firing, so a retry sends its own and a firing that is
 *  over can be told from the one under way (the server's endedRunResume). */
export const resumeClientId = (taskId: string, threadId: string, generation: number | undefined): string => `run-resume:${taskId}:${threadId}:${generation ?? 0}`;
/** The task and firing such an id names, or null for any other id. */
export function resumedFiringOf(clientId: string | null | undefined): { taskId: string; generation: number } | null {
  const m = clientId?.match(/^run-resume:([^:]+):.+:(\d+)$/);
  return m ? { taskId: m[1]!, generation: Number(m[2]) } : null;
}

/** Whether a firing of the trigger is under way: its row is running, or paused while the run went on (a pause stops new firings, and
 *  the lease on a paused row is the run's). Ask this wherever "the trigger is running" means that a run holds it. */
export const firingUnderWay = (task: { status: string; lease_holder?: string | null }): boolean => task.status === "running" || (task.status === "paused" && !!task.lease_holder);

/** Whether somebody is driving the run now: a running row always (as on main, whatever its lease), a paused one only while its lease
 *  has not lapsed. `firingUnderWay` says the row still belongs to a firing, whatever the age of its lease, and is what resume, the
 *  beats, the reports, a cancel and a kill ask; this is what the readers that would otherwise wait on a dead daemon's run ask. */
export const firingDriven = (task: { status: string; lease_holder?: string | null; lease_expires_at?: number | null }, now: number): boolean => task.status === "running" || (firingUnderWay(task) && (task.lease_expires_at ?? 0) > now);

/** A paused trigger whose run is still being driven: what every screen asks to draw the running mark beside the paused one. It is
 *  `firingDriven` on a paused row and nothing else, so a dead machine's old lease never reads as a run. */
export const pausedRunGoing = (task: { status: string; lease_holder?: string | null; lease_expires_at?: number | null }, now: number): boolean => task.status === "paused" && firingDriven(task, now);

/** The sentence a pin the machine cannot honor fails a run with. */
export const PIN_NEVER_FALLS_BACK = "The run was not started on another account: a pin is a choice about who pays";

/** What every reason a run parked at a usage limit is not continued ends with: the daemon's and the server's. None of them names
 *  an account or a profile (they say where the thread is, not whose it is), so anyone may read them as they stand. */
export const PARKED_THREAD_NOT_CONTINUED = "so it was not continued and nothing was started in its place";

/** Whether a run failed because its pin could not be honored. The launch says so in its own words; an account's name in a
 *  summary says nothing about how the run ended. A parked thread that was not continued is no pin failure: its reason is true and names no pin. */
export const isPinFailure = (summary: string): boolean => !summary.includes(PARKED_THREAD_NOT_CONTINUED) && (summary.includes(PIN_NEVER_FALLS_BACK) || summary.includes("(saved: "));

/** A run's summary as someone other than the trigger's owner reads it. Which account or profile it is pinned to, and what
 *  others the owner saved, is theirs to know. A failure of the pin says only that it was not available. Any other summary
 *  keeps its words and its outcome, with the pin's name taken out where it stands as a word of its own. */
export function runSummaryForOthers(summary: string | null | undefined, run: TriggerPins & { last_run_failed?: boolean | null } = {}): string | undefined {
  if (!summary) return summary ?? undefined;
  if (run.last_run_failed !== false && isPinFailure(summary)) {
    return "Failed: the run was not started because the account or profile this trigger is pinned to was not available. Only the trigger's owner sees which";
  }
  const names = [run.cc_account, ...triggerProfilesOf(run).map((p) => p.id)].filter((n): n is string => !!n).map((n) => n.replace(/[^\w]/g, "\\$&"));
  const listed = summary.replace(/ ?\(saved: [^)]*\)/g, "");
  return names.length ? listed.replace(new RegExp(`(?<![\\w.-])(?:${names.join("|")})(?![\\w-]|\\.\\w)`, "gi"), "[hidden]") : listed;
}

/** Why a run whose agent definition is gone does not start: it may be what made the run read-only. The daemon words its
 *  failure with it, and the server words an older daemon's refusal the same way (that daemon would run without it). */
export const definitionGoneReason = (name: string): string => `agent definition "${name}" no longer exists. Restore it, or point the trigger at another with cast trigger update`;

/** The error an older daemon's claim of a trigger it cannot run is answered with. */
export const OLD_DAEMON_PIN_ERROR =
  "This machine's codecast is older than this trigger (its agent or account pin is newer than it knows). Update it with: cast update. The run was not started on another account or agent";

/** What this daemon can do with a trigger, said at each poll and claim. A daemon that lacks one is refused such a trigger, never handed it. */
export const TRIGGER_DAEMON_ABILITIES = {
  /** It launches every client and honors a trigger's account pins. */
  run_pins: true,
  /** And the profile pins of OpenCode and Codex runs, which a daemon that only knows run_pins would start on the machine's own login. */
  profile_pins: true,
  /** And it starts a Codex run in its profile's app-server, which one with profile_pins alone refuses. */
  codex_profile_runs: true,
  /** And a Codex run under a profile that stopped at a usage limit is taken up in its own thread, never started over. */
  codex_parked_resume: true,
} as const;

/** Whether `conv` is the conversation the claim in flight began, and not a session that existed before it (a parked run
 *  it resumes included: that run keeps the pins it began with) or the one the trigger was armed from. */
export function beganWithThisRun(
  task: { firing_claimed_at?: number; created_by_conversation_id?: unknown },
  conv: { _id: unknown; _creationTime: number },
): boolean {
  if (task.created_by_conversation_id && String(task.created_by_conversation_id) === String(conv._id)) return false;
  return conv._creationTime >= (task.firing_claimed_at ?? 0);
}

/** The pins a trigger's run carries on its own conversation row, for a spawned run only (an inject trigger has no
 *  run of its own). Every later launch of the run reads its account and profile from that row: a person's reply,
 *  a revived pane, limit recovery. `cc_pin_fixed` tells the account rules (resumePinFor, the switch and the model
 *  room moves) that this pin is a choice about who pays and is never moved to an account with room. */
export function runPinsOf(
  task: { cc_account?: string; claude_profile?: string; codex_profile?: string; opencode_profile?: string; originating_conversation_id?: unknown },
  conv: { cc_account?: string; claude_profile?: string; codex_profile?: string; opencode_profile?: string; cc_pin_fixed?: boolean; cc_account_auto?: boolean },
): Record<string, unknown> {
  // A Codex or OpenCode run is no Claude account's: its profile goes on the row unless the row already has one, which
  // is the one the run launched under and keeps whatever a later edit of the trigger says. cc_pin_fixed is false: no
  // Claude account rule holds the run, and a reader who is not the trigger's owner is told no profile name (pinKeptFrom).
  if (!task.originating_conversation_id && !task.claude_profile && !task.cc_account) {
    const pinned = (["codex_profile", "opencode_profile"] as const).filter((f) => task[f]);
    if (!pinned.length || conv.cc_pin_fixed !== undefined) return {};
    return { ...Object.fromEntries(pinned.filter((f) => !conv[f]).map((f) => [f, task[f]])), cc_pin_fixed: false };
  }
  // The pin a run started with is the pin it keeps: a later edit of the trigger, or taking its pin away, changes the
  // next run and leaves this one on what it was launched under.
  if (conv.cc_pin_fixed !== undefined || task.originating_conversation_id || (!task.cc_account && !task.claude_profile)) return {};
  const patch: Record<string, unknown> = {};
  if (conv.cc_account !== task.cc_account) patch.cc_account = task.cc_account;
  if (conv.claude_profile !== task.claude_profile) patch.claude_profile = task.claude_profile;
  patch.cc_pin_fixed = true;
  if (conv.cc_account_auto === true) patch.cc_account_auto = false;
  return patch;
}
