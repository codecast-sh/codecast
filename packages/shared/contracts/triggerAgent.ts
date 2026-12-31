// What each local agent client can do in a trigger run, as data, and the one refusal every door reads
// (`cast trigger add`/`update`, the backend's writers, the scheduler at launch). A run starts headless
// with no person at it, so a client that cannot honor a choice must say so when the trigger is armed,
// never fail at 3 am. PURE isomorphic data: no Node or DOM APIs.
import type { LocalAgentClientId } from "./agentClients";

export interface TriggerClientSupport {
  /** A read-only run (`--safe`) is fenced: write tools removed, state-changing commands denied. */
  readOnlyFence: boolean;
  /** A saved Claude account (`--account`) can carry the run. */
  account: boolean;
  /** A Claude provider profile (`--profile`) can carry the run. */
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
  codex: NONE,
  cursor: NONE,
  gemini: NONE,
  opencode: NONE,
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

/** Whether a run on this client needs a daemon that knows the client table and the pins: Claude and Codex are
 *  what every daemon launches. */
export function triggerNeedsNewDaemon(task: { agent_type?: string | null; cc_account?: string | null; claude_profile?: string | null }): boolean {
  const client = triggerClientOf(task.agent_type);
  return !!task.cc_account || !!task.claude_profile || (client !== null && client !== "claude" && client !== "codex");
}

/** Whether a trigger's runs are turns of a session that is already there (bound with --for, a role's seat, a project's main
 *  session). They use the account and profile that session runs on, so there is no pin to pick. */
export function triggerRunsInSession(t: { originating_conversation_id?: unknown; role_id?: unknown; project_id?: unknown; project_spawn?: boolean | null }): boolean {
  return !!t.originating_conversation_id || !!t.role_id || (!!t.project_id && !t.project_spawn);
}

export interface TriggerAgentChoice {
  agent_type?: string | null;
  /** "propose" is read-only. */
  mode?: string | null;
  cc_account?: string | null;
  claude_profile?: string | null;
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
  if (choice.cc_account && choice.claude_profile) {
    return {
      kind: "two_pins",
      cli: "A Claude account and a provider profile are two ways to pick who runs it: pass one of --account and --profile",
      plain: "A Claude account and a provider profile are two ways to pick who runs it. Keep one",
    };
  }
  if (choice.cc_account) {
    if (!support.account) return { kind: "account_client", cli: `${client} runs take no Claude account: --account is for claude runs`, plain: `${client} runs take no Claude account. Remove the account, or run it as claude` };
    if (!ACCOUNT_NAME_RE.test(choice.cc_account)) return { kind: "account_name", cli: `"${choice.cc_account}" is not an account name: see cast accounts ls`, plain: `"${choice.cc_account}" is not an account name` };
  }
  if (choice.claude_profile) {
    if (!support.profile) return { kind: "profile_client", cli: `${client} runs take no Claude provider profile: --profile is for claude runs`, plain: `${client} runs take no Claude provider profile. Remove the profile, or run it as claude` };
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(choice.claude_profile)) return { kind: "profile_name", cli: `"${choice.claude_profile}" is not a profile id: see cast profiles ls`, plain: `"${choice.claude_profile}" is not a profile id` };
  }
  const def = choice.definition;
  const defName = def?.name ? ` "${def.name}"` : "";
  const defReadOnly = def?.mode === "propose";
  const readOnly = choice.mode === "propose" || defReadOnly;
  const legacyCodex = choice.existing === true && choice.storedAgent === "codex" && choice.mode === "propose" && !defReadOnly;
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
export function triggerPinLabel(t: { cc_account?: string | null; claude_profile?: string | null }): string | undefined {
  return t.cc_account ? `account ${t.cc_account}` : t.claude_profile ? `profile ${t.claude_profile}` : undefined;
}

/** The agent a trigger's spawned runs start, for a row or a line: the client and its model, the definition that
 *  picks it when the trigger names none, and the pin. "claude/default", "opencode/default", "as scout/default". */
export function triggerAgentLabel(t: { agent_type?: string | null; model?: string | null; agent_definition?: string | null; cc_account?: string | null; claude_profile?: string | null }): string {
  // A hosted row (agent_type "codecast") has no local client, model or pin: its type is the whole label.
  if (t.agent_type && triggerClientOf(t.agent_type) === null) return t.agent_type;
  const agent = t.agent_type || (t.agent_definition ? `as ${t.agent_definition}` : "claude");
  const pin = triggerPinLabel(t);
  return `${agent}/${t.model || "default"}${pin ? ` (${pin})` : ""}`;
}

/** The sentence a pin the machine cannot honor fails a run with. */
export const PIN_NEVER_FALLS_BACK = "The run was not started on another account: a pin is a choice about who pays";

/** Whether a run failed because its pin could not be honored. The launch says so in its own words; an account's name in a
 *  summary says nothing about how the run ended. */
export const isPinFailure = (summary: string): boolean => summary.includes(PIN_NEVER_FALLS_BACK) || summary.includes("(saved: ");

/** A run's summary as someone other than the trigger's owner reads it. Which account or profile it is pinned to, and what
 *  others the owner saved, is theirs to know. A failure of the pin says only that it was not available. Any other summary
 *  keeps its words and its outcome, with the pin's name taken out where it stands as a word of its own. */
export function runSummaryForOthers(summary: string | null | undefined, run: { cc_account?: string | null; claude_profile?: string | null; last_run_failed?: boolean | null } = {}): string | undefined {
  if (!summary) return summary ?? undefined;
  if (run.last_run_failed !== false && isPinFailure(summary)) {
    return "Failed: the run was not started because the account or profile this trigger is pinned to was not available. Only the trigger's owner sees which";
  }
  const names = [run.cc_account, run.claude_profile].filter((n): n is string => !!n).map((n) => n.replace(/[^\w]/g, "\\$&"));
  const listed = summary.replace(/ ?\(saved: [^)]*\)/g, "");
  return names.length ? listed.replace(new RegExp(`(?<![\\w.-])(?:${names.join("|")})(?![\\w-]|\\.\\w)`, "gi"), "[hidden]") : listed;
}

/** Why a run whose agent definition is gone does not start: it may be what made the run read-only. The daemon words its
 *  failure with it, and the server words an older daemon's refusal the same way (that daemon would run without it). */
export const definitionGoneReason = (name: string): string => `agent definition "${name}" no longer exists. Restore it, or point the trigger at another with cast trigger update`;

/** The error an older daemon's claim of a trigger it cannot run is answered with. */
export const OLD_DAEMON_PIN_ERROR =
  "This machine's codecast is older than this trigger (its agent or account pin is newer than it knows). Update it with: cast update. The run was not started on another account or agent";
