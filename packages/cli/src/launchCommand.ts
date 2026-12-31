// Fresh-session launch command construction, pulled out of the daemon's start
// path so it is unit-testable per client. The binary itself is a registry lookup
// (AGENT_CLIENTS[agentType].binary); this module owns the ARG list and the one
// place the daemon reads a client's configured base args.
//
// buildLaunchArgs is pure: it takes the already-resolved flag strings (permission
// flags, default-param flags, model alias, effort) and returns the raw arg list
// plus whether the daemon should fire the one-time "codex is running in full-access
// mode" notification. getPermissionFlags / getDefaultParamFlags live here so the
// TUI launch path and `cast exec` (print mode) share one mapping.
import {
  AGENT_CLIENTS,
  CLAUDE_EFFORT_LEVELS,
  CODEX_EFFORT_LEVELS,
  GROK_EFFORT_LEVELS,
  MUSE_EFFORT_LEVELS,
  ANTIGRAVITY_EFFORT_LEVELS,
  agyEffortForModel,
  splitJoinedModelEffort,
  PI_EFFORT_LEVELS,
  cloudAgentModel,
  findModelOption,
  type AgentClientId, localAgentClient
} from "@codecast/shared/contracts";
import { getAgentArgs, type Config } from "./config/types.js";
import { readAntigravitySettingsModel } from "./antigravityLocal.js";
import { stableClaudeBinary } from "./stableClaudeBinary.js";
import { shellArg } from "./shellQuote.js";
import type { ApprovalPolicy, SandboxMode, ThreadStartParams } from "./codexAppServer.js";

export function blankCodexRecoveryParams(
  data: { conversation: { agent_type?: string; model?: string | null; effort?: string; message_count?: number }; messages: unknown[] },
  cwd: string | null,
  permissions: { approvalPolicy: ApprovalPolicy; sandbox: SandboxMode },
): ThreadStartParams | null {
  if (data.conversation.agent_type !== "codex" || data.messages.length > 0 || (data.conversation.message_count ?? 0) > 0 || !cwd) return null;
  const { model, effort } = data.conversation;
  return {
    cwd,
    ...permissions,
    ...(model ? { model: findModelOption("codex", model)?.cliAlias ?? model } : {}),
    ...(effort && (CODEX_EFFORT_LEVELS as readonly string[]).includes(effort)
      ? { config: { model_reasoning_effort: effort } }
      : {}),
  };
}

function codexPermissionArgs(args: readonly string[]): Array<[string, string | undefined]> {
  const options: Array<[string, string | undefined]> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    const parts = arg.split("=", 2);
    let flag = parts[0]!;
    let inline: string | undefined = parts[1];
    if (/^-[sa]/.test(arg)) {
      flag = arg.slice(0, 2);
      inline = arg.length > 2 ? arg.slice(2).replace(/^=/, "") : undefined;
    }
    if (flag === "--sandbox" || flag === "-s" || flag === "--ask-for-approval" || flag === "-a") {
      options.push([flag, inline ?? (args[i + 1] === "--" ? undefined : args[++i])]);
    } else if (arg === "--dangerously-bypass-approvals-and-sandbox" || arg === "--yolo" || arg === "--full-auto") {
      options.push([arg, undefined]);
    }
  }
  return options;
}

export function codexPermissionsFromArgs(args: readonly string[]): { sandbox: SandboxMode; approvalPolicy: ApprovalPolicy } {
  let sandbox: SandboxMode = "workspace-write";
  let approvalPolicy: ApprovalPolicy = "on-request";
  for (const [flag, value] of codexPermissionArgs(args)) {
    if (flag === "--dangerously-bypass-approvals-and-sandbox" || flag === "--yolo") {
      sandbox = "danger-full-access";
      approvalPolicy = "never";
    } else if (flag === "--full-auto") {
      sandbox = "workspace-write";
      approvalPolicy = "on-request";
    } else if (flag === "--sandbox" || flag === "-s") {
      if (value === "read-only" || value === "workspace-write" || value === "danger-full-access") sandbox = value;
    } else if (flag === "--ask-for-approval" || flag === "-a") {
      if (value === "untrusted" || value === "on-failure" || value === "on-request" || value === "never") approvalPolicy = value;
    }
  }
  return { sandbox, approvalPolicy };
}

/**
 * The single seam for reading a client's user-configured base launch args.
 * Delegates to the agent_args map accessor (ct-39076), which falls back to the
 * legacy claude_args/codex_args fields; an explicit "" in the map wins. Clients
 * with no configured args get "".
 * NOTE: parameter order is (agentType, config) here but (config, clientId) on
 * getAgentArgs — keep the delegation as the only crossing point.
 */
export function getConfiguredAgentArgs(agentType: AgentClientId, config: Config | null | undefined): string {
  return getAgentArgs(config, agentType) ?? "";
}

/** The claude permission flags that must not be doubled up when the user already
 *  pinned one in their configured args. */
function claudeArgsPinPermission(configuredArgs: string): boolean {
  return configuredArgs.includes("--dangerously-skip-permissions")
    || configuredArgs.includes("--permission-mode")
    || configuredArgs.includes("--allow-dangerously-skip-permissions");
}

function splitFlags(flags: string | null | undefined): string[] {
  return flags ? flags.split(/\s+/).filter(Boolean) : [];
}

/**
 * Permission flags the daemon (and `cast exec`) pass at launch. Default is
 * bypass so a session started from the web or a script doesn't sit on a TUI
 * prompt nobody can answer. Returns null when the user's configured args
 * already pin a mode, so we never double up.
 */
const CLAUDE_PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"]);

/** Claude's permission flags for a session that already runs in `mode` (the
 *  last mode its hooks or SDK host reported): a resume onto another backend
 *  keeps the mode the person chose instead of falling back to the machine's
 *  launch default. Unknown or absent modes fall back to that default. A
 *  non-bypass mode keeps bypass reachable from the mode control, as the
 *  "default" machine setting does. */
export function claudePermissionFlagsFor(mode: string | null | undefined, config?: Config | null): string | null {
  if (!mode || !CLAUDE_PERMISSION_MODES.has(mode)) return getPermissionFlags("claude", config);
  return mode === "bypassPermissions" ? "--permission-mode bypassPermissions" : `--permission-mode ${mode} --allow-dangerously-skip-permissions`;
}

/** Whether a Claude permission prompt is allowed without asking anyone, the
 *  rule statusHook.ts's claude_never_asks applies to tmux sessions. A session
 *  in bypass mode never asks, and neither does any session but a plan-mode one
 *  while the machine's agent_permission_modes.claude is not "default". Claude
 *  Code still raises its built-in rm safety check in bypass mode; this answers
 *  that too. Questions (AskUserQuestion, ExitPlanMode) always reach a person. */
export function claudeNeverAsks(toolName: string, permissionMode: string | null | undefined, config?: Config | null): boolean {
  if (toolName === "AskUserQuestion" || toolName === "ExitPlanMode") return false;
  if (permissionMode === "bypassPermissions") return true;
  return permissionMode !== "plan" && config?.agent_permission_modes?.claude !== "default";
}

export function getPermissionFlags(agentType: AgentClientId, config?: Config | null): string | null {
  const modes = config?.agent_permission_modes;

  if (agentType === "claude") {
    if (modes?.claude === "bypass") return "--permission-mode bypassPermissions";
    if (modes?.claude === "default") return "--allow-dangerously-skip-permissions";
    return "--permission-mode bypassPermissions";
  } else if (agentType === "codex") {
    const existing = getAgentArgs(config, "codex") || "";
    if (codexPermissionArgs(splitFlags(existing)).length) return null;
    if (modes?.codex === "full_auto") return "--full-auto";
    if (modes?.codex === "default") return null;
    return "--dangerously-bypass-approvals-and-sandbox";
  } else if (agentType === "grok") {
    const existing = getAgentArgs(config, "grok") || "";
    if (existing.includes("--permission-mode") || existing.includes("--always-approve")) return null;
    return "--permission-mode bypassPermissions";
  } else if (agentType === "muse") {
    // Muse runs YOLO by default: `--yolo` disables approval prompts AND the
    // sandbox and trusts the workspace, so a managed session never parks on
    // a TUI prompt nobody can answer. An explicit "default" mode opts back
    // into the standard on-request model (no flags); any approval flag
    // already in agent_args.muse also suppresses the default.
    const existing = getAgentArgs(config, "muse") || "";
    if (existing.includes("--disable-approval") || existing.includes("--approval-mode") || existing.includes("--yolo")) return null;
    if (modes?.muse === "default") return null;
    return "--yolo";
  } else if (agentType === "cursor") {
    // A managed cursor-agent is driven from the web, and its "Run this
    // command?" menu is invisible there (no pane prompt monitoring), so it
    // launches with Run Everything unless the user pinned a mode.
    const existing = getAgentArgs(config, "cursor") || "";
    if (/(?:^|\s)(?:--force|-f|--yolo|--mode|--plan)\b/.test(existing)) return null;
    if (modes?.cursor === "default") return null;
    return "--force";
  } else if (agentType === "antigravity") {
    // A managed agy pane is driven from the web, and nothing watches its pane
    // for permission prompts, so it launches with every tool request
    // auto-approved (--dangerously-skip-permissions; agy --help). A --mode or
    // the flag itself pinned in agent_args.antigravity wins; "auto" runs agy's
    // sandboxed auto mode (--mode auto), and "default" omits the flag so agy's
    // own settings.json agentMode applies.
    const existing = getAgentArgs(config, "antigravity") || "";
    if (/(?:^|\s)(?:--dangerously-skip-permissions|--mode)\b/.test(existing)) return null;
    if (modes?.antigravity === "auto") return "--mode auto";
    if (modes?.antigravity === "default") return null;
    return "--dangerously-skip-permissions";
  } else if (agentType === "gemini") {
    // gemini flags TBD for TUI launch; print mode adds --yolo separately.
  }

  return null;
}

/** Extra `--flag value` (or valueless `--flag`) pairs from config.agent_default_params. */
export function getDefaultParamFlags(agentType: AgentClientId, config?: Config | null): string | null {
  const params = config?.agent_default_params?.[agentType];
  if (!params || Object.keys(params).length === 0) return null;
  return Object.entries(params).map(([k, v]) => (v ? `--${k} ${v}` : `--${k}`)).join(" ");
}

/**
 * Explicit `--permission-mode` from `cast exec`, overriding config. Unknown
 * values pass through as claude/grok's native `--permission-mode <value>`
 * for those two clients and are ignored elsewhere.
 */
export function permissionFlagsForMode(
  agentType: AgentClientId,
  mode: string,
  configuredArgs: string,
): string | null {
  const m = mode.trim();
  if (!m) return null;
  if (agentType === "claude") {
    if (claudeArgsPinPermission(configuredArgs)) return null;
    if (m === "bypass") return "--permission-mode bypassPermissions";
    if (m === "default") return "--allow-dangerously-skip-permissions";
    return `--permission-mode ${m}`;
  }
  if (agentType === "codex") {
    if (codexPermissionArgs(splitFlags(configuredArgs)).length) return null;
    if (m === "bypass") return "--dangerously-bypass-approvals-and-sandbox";
    if (m === "full_auto") return "--full-auto";
    if (m === "default") return null;
    return null;
  }
  if (agentType === "grok") {
    if (configuredArgs.includes("--permission-mode") || configuredArgs.includes("--always-approve")) return null;
    if (m === "bypass") return "--permission-mode bypassPermissions";
    if (m === "default") return null;
    return `--permission-mode ${m}`;
  }
  if (agentType === "muse") {
    if (configuredArgs.includes("--disable-approval") || configuredArgs.includes("--approval-mode") || configuredArgs.includes("--yolo")) return null;
    // "bypass" is muse's own `--yolo` (no approvals, no sandbox, workspace
    // trusted) — the mode the daemon also defaults to when nothing is stored.
    if (m === "bypass") return "--yolo";
    if (m === "default") return null;
    return `--approval-mode ${m}`;
  }
  if (agentType === "antigravity") {
    if (/(?:^|\s)(?:--dangerously-skip-permissions|--mode)\b/.test(configuredArgs)) return null;
    if (m === "bypass") return "--dangerously-skip-permissions";
    if (m === "default") return null;
    // agy's own execution modes: accept-edits | auto | plan.
    return ["accept-edits", "auto", "plan"].includes(m) ? `--mode ${m}` : null;
  }
  return null;
}

/** Picker key (`opus`) or raw id → the launch-flag value. `default` omits the flag. */
export function resolvePrintModelAlias(agentType: AgentClientId, model: string | undefined): string | undefined {
  if (!model || model === "default") return undefined;
  const opt = findModelOption(agentType, model);
  if (opt) return opt.cliAlias;
  return model;
}

export interface LaunchArgsInput {
  agentType: AgentClientId;
  /** From getConfiguredAgentArgs — the client's configured base args. */
  configuredArgs: string;
  /** From getPermissionFlags(agentType, config). */
  permFlags: string | null;
  /** From getDefaultParamFlags(agentType, config). */
  defaultFlags: string | null;
  /** requestedModelOpt?.cliAlias for the per-session model choice. */
  modelAlias?: string;
  /** The per-session effort choice, unvalidated (validated here per client). */
  requestedEffort?: string;
  /** The pre-assigned claude session id (claude only), if any. */
  assignedClaudeSessionId?: string | null;
  /** Saved `model` label from ~/.gemini/antigravity-cli/settings.json when launching antigravity without --model (resolved automatically when omitted). */
  antigravitySettingsModel?: string | null;
  /** config.agent_permission_modes?.codex is set — suppresses the bypass notice. */
  hasCodexPermissionMode?: boolean;
}

export interface LaunchArgsResult {
  binaryArgs: string[];
  /** True when codex is defaulting to full-access with no explicit config — the
   *  daemon fires the one-time notification. */
  notifyCodexBypass: boolean;
}

/**
 * Build the raw binary args for a fresh launch, per client. Byte-identical to the
 * old inline if/else chain: codex and claude fold in configured args + permission
 * flags (claude also `--session-id`); default-param flags apply to all; model /
 * effort append last so the per-session choice wins. cursor/gemini contribute no
 * args today. The daemon sanitizes the result (sanitizeBinaryArgs) afterward.
 */
export function buildLaunchArgs(input: LaunchArgsInput): LaunchArgsResult {
  const { agentType, configuredArgs, permFlags, defaultFlags } = input;
  const args: string[] = [];
  const codexPromptArgs: string[] = [];
  let notifyCodexBypass = false;

  if (agentType === "codex") {
    const configured = splitFlags(configuredArgs);
    const end = configured.indexOf("--");
    if (end !== -1) codexPromptArgs.push(...configured.splice(end));
    args.push(...configured);
    if (permFlags) {
      args.push(...permFlags.split(/\s+/).filter(Boolean));
      if (!configuredArgs && !input.hasCodexPermissionMode) notifyCodexBypass = true;
    }
  } else if (agentType === "claude") {
    if (configuredArgs) args.push(...configuredArgs.split(/\s+/).filter(Boolean));
    if (permFlags && !claudeArgsPinPermission(configuredArgs)) {
      args.push(...permFlags.split(/\s+/).filter(Boolean));
    }
    args.push(...claudeSessionIdArgs(input.assignedClaudeSessionId, configuredArgs));
  } else if (agentType === "opencode") {
    if (configuredArgs) args.push(...configuredArgs.split(/\s+/).filter(Boolean));
    // A managed opencode session is driven from the web and can't answer the TUI's
    // permission prompts (the daemon does no pane prompt monitoring for opencode),
    // so it launches auto-approved — its full-access default, matching how codex
    // (--full-auto) and claude (--dangerously-skip-permissions) launch here. Skip if
    // the user already pinned --auto in their configured args.
    if (!configuredArgs.includes("--auto")) args.push("--auto");
  } else if (agentType === "pi") {
    // pi passes through the user's configured args (agent_args.pi) and takes no
    // permission flags; its model/thinking flags are per-session and appended in
    // the model/effort block below. Without this branch the configured args are
    // dropped.
    if (configuredArgs) args.push(...configuredArgs.split(/\s+/).filter(Boolean));
  } else if (agentType === "grok") {
    // grok folds in configured args + the daemon's permission flags
    // (`--permission-mode bypassPermissions` — grok uses claude's exact flag
    // spelling). getPermissionFlags already returns null when agent_args.grok
    // pins a permission mode, so concatenating can't double up (codex shape).
    if (configuredArgs) args.push(...configuredArgs.split(/\s+/).filter(Boolean));
    if (permFlags) args.push(...permFlags.split(/\s+/).filter(Boolean));
  } else if (agentType === "muse" || agentType === "cursor" || agentType === "antigravity") {
    // Same grok/codex shape: configured args + the permission flag
    // (`--disable-approval` / `--force` / `--dangerously-skip-permissions`),
    // with getPermissionFlags yielding
    // null when agent_args pins a mode.
    if (configuredArgs) args.push(...configuredArgs.split(/\s+/).filter(Boolean));
    if (permFlags) args.push(...permFlags.split(/\s+/).filter(Boolean));
  }
  // gemini: no configured args or permission flags today.

  if (defaultFlags) args.push(...defaultFlags.split(/\s+/).filter(Boolean));

  appendModelEffortFlags(args, input);
  args.push(...codexPromptArgs);

  return { binaryArgs: args, notifyCodexBypass };
}

/** `args` with `extra` in front of a `--`: what follows it is the prompt (codex_args can end in one), so a flag after it is a word. */
export function beforePrompt(args: string[], extra: readonly string[]): string[] {
  const end = args.indexOf("--");
  return end < 0 ? [...args, ...extra] : [...args.slice(0, end), ...extra, ...args.slice(end)];
}

/** Last `--model <val>` or `--model=<val>` in an argv list (stopping at `--`). */
function lastModelFlagValue(args: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--model") {
      const next = args[i + 1];
      if (next && next !== "--") { found = next.replace(/^(['"])(.*)\1$/, "$2"); i++; }
    } else if (arg.startsWith("--model=")) {
      const val = arg.slice("--model=".length).replace(/^(['"])(.*)\1$/, "$2");
      if (val) found = val;
    }
  }
  return found;
}

/** Per-session model/effort, appended AFTER config/default flags so the
 *  per-session choice wins (both CLIs take the last occurrence). Shared by
 *  TUI launch and print mode. */
export function appendModelEffortFlags(
  args: string[],
  input: { agentType: AgentClientId; modelAlias?: string; requestedEffort?: string; antigravitySettingsModel?: string | null; priorArgs?: readonly string[] },
): void {
  const { agentType } = input;
  // A cloud choice runs on the provider's machines (cloudAgents/), never as a local flag.
  const modelAlias = input.modelAlias && cloudAgentModel(agentType, input.modelAlias) === null ? input.modelAlias : undefined;
  if (agentType === "claude") {
    if (modelAlias) args.push("--model", modelAlias);
    if (input.requestedEffort && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)) {
      args.push("--effort", input.requestedEffort);
    }
  } else if (agentType === "codex") {
    if (modelAlias) args.push("-m", modelAlias);
    if (input.requestedEffort && (CODEX_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)) {
      args.push("-c", `model_reasoning_effort=${input.requestedEffort}`);
    }
  } else if (agentType === "opencode") {
    // opencode selects a model with `-m provider/model` (the picker's cliAlias);
    // it has no reasoning-effort launch flag.
    if (modelAlias) args.push("-m", modelAlias);
  } else if (agentType === "pi") {
    // pi selects a model with `--model provider/model`; its `--thinking` levels
    // ride the effort slot (launch-time only, like codex).
    if (modelAlias) args.push("--model", modelAlias);
    if (input.requestedEffort && (PI_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)) {
      args.push("--thinking", input.requestedEffort);
    }
  } else if (agentType === "grok") {
    // grok selects a model with `-m <model-id>` (bare id, e.g. grok-4.6) and
    // takes reasoning effort as a launch flag (`--reasoning-effort`; the TUI's
    // effort menu is interactive-only, like codex's).
    if (modelAlias) args.push("-m", modelAlias);
    if (input.requestedEffort && (GROK_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)) {
      args.push("--reasoning-effort", input.requestedEffort);
    }
  } else if (agentType === "cursor") {
    // cursor-agent selects a model with `--model <id>` (e.g. gpt-5, sonnet-4);
    // it has no reasoning-effort flag, effort rides the model id.
    if (modelAlias) args.push("--model", modelAlias);
  } else if (agentType === "muse") {
    // muse selects a model with `--model <model-id>` (bare id, e.g.
    // muse-spark-1.3-contributor) and takes reasoning effort as
    // `--reasoning-effort` (none|minimal|low|medium|high|xhigh|max|ultra).
    if (modelAlias) args.push("--model", modelAlias);
    if (input.requestedEffort && (MUSE_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)) {
      args.push("--reasoning-effort", input.requestedEffort);
    }
  } else if (agentType === "antigravity") {
    // agy takes the base model id and the effort apart (`--model gemini-4-neon
    // --effort low` ran as gemini-4-neon-low, verified on agy 1.6.3) and rejects
    // combining a joined model id (`gemini-4-neon-high`) with `--effort`.
    // Orchestrator and legacy rows refuse --effort, and Carbon/Claude 5.5 cap
    // at `high` (hard-erroring on `xhigh`), so agyEffortForModel omits or clamps
    // unsupported levels. When no --model is passed, agy validates against
    // settings.json's saved model.
    const joinedAlias = modelAlias ? splitJoinedModelEffort("antigravity", modelAlias) : null;
    const pinnedModel = !modelAlias
      ? (lastModelFlagValue(args) ?? (input.priorArgs ? lastModelFlagValue(input.priorArgs) : undefined))
      : undefined;
    const joinedPinned = pinnedModel ? splitJoinedModelEffort("antigravity", pinnedModel) : null;
    const effectiveBase = joinedAlias?.model ?? modelAlias ?? joinedPinned?.model ?? pinnedModel;
    const settingsModel = !effectiveBase
      ? (input.antigravitySettingsModel !== undefined ? (input.antigravitySettingsModel ?? undefined) : readAntigravitySettingsModel())
      : undefined;
    const effort = agyEffortForModel(effectiveBase, input.requestedEffort, settingsModel);
    if (modelAlias) {
      args.push("--model", effort && joinedAlias ? joinedAlias.model : modelAlias);
    } else if (effort && joinedPinned) {
      args.push("--model", joinedPinned.model);
    }
    if (effort) args.push("--effort", effort);
  }
}

export interface LaunchBinaryDeps {
  warn?: (message: string) => void;
  /** Test seam for the macOS fixed-path claude copy. */
  stable?: (opts: { warn?: (message: string) => void }) => string | null;
}

/**
 * The binary a session launches or resumes with — a registry lookup, except
 * claude on macOS, which runs from its fixed-path copy (stableClaudeBinary) so
 * the user's folder grants survive Claude Code updates.
 */
export function launchBinary(agentType: AgentClientId, deps: LaunchBinaryDeps = {}): string {
  if (agentType === "claude") {
    const stable = (deps.stable ?? stableClaudeBinary)({ warn: deps.warn });
    if (stable) return stable;
  }
  return localAgentClient(agentType).binary;
}

export type PrintOutputFormat = "text" | "json" | "stream-json";

export interface PrintArgsInput {
  agentType: AgentClientId;
  prompt: string;
  configuredArgs: string;
  permFlags: string | null;
  defaultFlags: string | null;
  modelAlias?: string;
  requestedEffort?: string;
  antigravitySettingsModel?: string | null;
  outputFormat?: PrintOutputFormat;
  resumeId?: string;
  continueLast?: boolean;
  maxTurns?: number;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  jsonSchema?: string;
  bare?: boolean;
  worktree?: boolean | string;
  extraArgs?: string[];
  /** The pre-assigned claude session id for a fresh run (claude only; ignored
   *  when resuming or continuing). */
  assignedClaudeSessionId?: string;
  /** Print-mode auto-approve for clients whose TUI launch has no perm flags
   *  (cursor --force, gemini --yolo). Default true; `--permission-mode default`
   *  turns it off. */
  autoApprove?: boolean;
}

/** `--session-id <id>` for a claude launch, unless the configured args already pin one. */
export function claudeSessionIdArgs(assigned: string | null | undefined, configuredArgs: string): string[] {
  return assigned && !configuredArgs.includes("--session-id") ? ["--session-id", assigned] : [];
}

export interface PrintArgsResult {
  binaryArgs: string[];
  /** Unified flags this client cannot honor; the CLI warns on these. */
  ignored: string[];
}

/**
 * Args for a client's native print / exec / run mode. Shares configured args,
 * permission flags, and model/effort mapping with TUI launch, then wraps them
 * in the client's print-mode token from the registry.
 */
export function buildPrintArgs(input: PrintArgsInput): PrintArgsResult {
  const { agentType, prompt } = input;
  const print = localAgentClient(agentType).printMode;
  const ignored: string[] = [];
  const args: string[] = [];
  const codexPromptArgs: string[] = [];

  if (print.kind === "subcommand") args.push(print.token);

  if (input.resumeId && input.continueLast) {
    // Resume names a session; continue is redundant.
  }
  if (agentType === "codex") {
    if (input.resumeId) args.push("resume", input.resumeId);
    else if (input.continueLast) args.push("resume", "--last");
  } else if (agentType === "opencode") {
    if (input.resumeId) args.push("-s", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  } else if (agentType === "pi") {
    if (input.resumeId) args.push("--session", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  } else if (agentType === "muse") {
    // `muse exec --session-id <uuid>` CONTINUES the session: verified live
    // (scratch HOME, echo provider) — the follow-up prompt appends a second
    // `started` run event to the SAME session.jsonl. No --last/--continue
    // analog on exec, so continueLast is dropped.
    if (input.resumeId) args.push("--session-id", input.resumeId);
  } else if (agentType === "gemini") {
    if (input.resumeId) args.push("-r", input.resumeId);
    else if (input.continueLast) args.push("-r", "latest");
  } else if (agentType === "antigravity") {
    // `agy --conversation <id>` / `--continue` (agy --help).
    if (input.resumeId) args.push("--conversation", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  } else {
    if (input.resumeId) args.push("--resume", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  }

  if (agentType === "claude" && !input.resumeId && !input.continueLast) {
    args.push(...claudeSessionIdArgs(input.assignedClaudeSessionId, input.configuredArgs));
  }

  const configured = splitFlags(input.configuredArgs);
  const end = configured.indexOf("--");
  if (agentType === "codex" && end !== -1) codexPromptArgs.push(...configured.splice(end));
  args.push(...configured);

  if (agentType === "opencode" && !input.configuredArgs.includes("--auto") && input.autoApprove !== false) {
    args.push("--auto");
  }

  const perm = splitFlags(input.permFlags);
  if (perm.length) {
    if (agentType === "claude" && claudeArgsPinPermission(input.configuredArgs)) {
      // configured args already pin a mode
    } else {
      args.push(...perm);
    }
  } else if (input.autoApprove !== false && !input.configuredArgs) {
    // TUI launch has no permission flags for cursor/gemini; print mode
    // still auto-approves so a script does not hang on a prompt.
    if (agentType === "cursor") args.push("--force");
    else if (agentType === "gemini") args.push("--yolo");
  }

  if (input.defaultFlags) args.push(...splitFlags(input.defaultFlags));

  // Headless cursor-agent refuses an untrusted workspace unless told; the TUI
  // asks instead (answered by acceptTrustPrompt).
  if (agentType === "cursor" && !args.includes("--trust")) args.push("--trust");

  appendModelEffortFlags(args, input);
  if (agentType === "gemini" && input.modelAlias) {
    args.push("--model", input.modelAlias);
  }

  pushOutputFormat(args, agentType, input.outputFormat, ignored);

  if (input.maxTurns != null) {
    if (agentType === "claude" || agentType === "grok") {
      args.push("--max-turns", String(input.maxTurns));
    } else {
      ignored.push("--max-turns");
    }
  }

  if (input.systemPrompt) {
    if (agentType === "claude" || agentType === "pi") args.push("--system-prompt", input.systemPrompt);
    else if (agentType === "grok") args.push("--system-prompt-override", input.systemPrompt);
    else ignored.push("--system-prompt");
  }
  if (input.appendSystemPrompt) {
    if (agentType === "claude" || agentType === "pi") args.push("--append-system-prompt", input.appendSystemPrompt);
    else if (agentType === "grok") args.push("--rules", input.appendSystemPrompt);
    else ignored.push("--append-system-prompt");
  }
  if (input.jsonSchema) {
    if (agentType === "claude" || agentType === "grok" || agentType === "antigravity") args.push("--json-schema", input.jsonSchema);
    else ignored.push("--json-schema");
  }
  if (input.bare) {
    if (agentType === "claude") args.push("--bare");
    else if (agentType === "opencode") args.push("--pure");
    else ignored.push("--bare");
  }
  if (input.worktree) {
    const name = typeof input.worktree === "string" ? input.worktree : undefined;
    if (agentType === "grok" || agentType === "cursor" || agentType === "gemini") {
      if (name) args.push("--worktree", name);
      else args.push("--worktree");
    } else {
      ignored.push("--worktree");
    }
  }

  args.push(...codexPromptArgs);
  if (print.kind === "flag") {
    if (print.promptAsValue) args.push(print.token, prompt);
    else {
      args.push(print.token);
      if (prompt) args.push(prompt);
    }
  } else if (prompt) {
    args.push(prompt);
  }

  if (input.extraArgs?.length) args.push(...input.extraArgs);

  return { binaryArgs: args, ignored };
}

function pushOutputFormat(
  args: string[],
  agentType: AgentClientId,
  format: PrintOutputFormat | undefined,
  ignored: string[],
): void {
  if (!format || format === "text") return;
  if (agentType === "claude" || agentType === "cursor" || agentType === "gemini" || agentType === "antigravity") {
    // agy: --output-format text|json|stream-json (stream-json emits init,
    // step_update and result events, measured on 1.5.14).
    args.push("--output-format", format);
    return;
  }
  if (agentType === "grok") {
    args.push("--output-format", format === "stream-json" ? "streaming-json" : "json");
    return;
  }
  if (agentType === "codex") {
    args.push("--json");
    return;
  }
  if (agentType === "opencode") {
    args.push("--format", "json");
    return;
  }
  if (agentType === "pi") {
    args.push("--mode", "json");
    return;
  }
  if (agentType === "muse") {
    // muse's `--json` emits machine-readable JSONL events on stdout (a
    // stream by construction), so both json and stream-json map onto it.
    if (format === "json" || format === "stream-json") args.push("--json");
    else ignored.push("--output-format");
    return;
  }
  ignored.push("--output-format");
}

/** Shell-quote a binary + args: the `--dry-run` display, and a command line sh runs. */
export function formatPrintCommand(binary: string, args: string[]): string {
  return [binary, ...args].map(shellArg).join(" ");
}

