// Curated model/effort options per agent — the single source of truth for the
// web pickers, the Convex dispatch payloads, and the daemon's launch-flag
// mapping. PURE isomorphic data.
//
// Keys are stable wire values (what the web sends and the conversation row
// stores as the REQUESTED value); labels are what pickers render; cliAlias is
// the value the agent itself understands — the launch flag (`--model`/`-m`)
// and, for clients that switch mid-session, the argument of the in-session
// `/model` command. Absent for "default" (= omit the flag and let the agent's
// own saved default win).

export interface ModelOption {
  key: string;
  label: string;
  /** One-line picker description. */
  hint?: string;
  /** Launch-flag / `/model` argument. Undefined = omit the flag ("default"). */
  cliAlias?: string;
  /**
   * How many tokens the model holds before it must compact — the denominator
   * for "this session carries 487k, which is half of what it can hold".
   * Undefined where we have no honest figure, and a surface that cannot name
   * the window renders the raw token count alone rather than a made-up share.
   */
  contextWindow?: number;
  /**
   * Accepted on the wire and recognized as a stored stamp, never listed by a
   * picker: a key some other control sets (a cloud launch's ask mode and
   * attempts, set by the composer's own switches).
   */
  hidden?: boolean;
}

// Context windows below are read off real sessions, not off a datasheet: the
// largest context any conversation on this fleet reported per model on
// 2026-09-18 was 952k (fable-5-1), 890k (opus-5), 214k (sonnet-5) and 465k
// (opus-4-8), so the Claude 5 family and Opus 4.8 all hold a million. Haiku 4.5
// is the documented 200k. A figure that is wrong shows up as a share over 100%,
// which is why measuring beats guessing here.
/** The small Claude model codecast's own calls run on: titles, summaries,
 *  briefs, ask, triage, and the Free plan's assistant. It refuses any
 *  temperature, and it thinks by default inside max_tokens. */
export const CHEAP_MODEL = "claude-haiku-5-5";

/**
 * Whether a one-shot model call on this model runs with thinking off. The
 * cheap model thinks by default and its thinking spends the reply's
 * max_tokens, so the server's API body turns it off (convex lib/anthropic.ts)
 * and a subscription call (cli subscriptionCall.ts) does the same; every other
 * model thinks as the API's default has it, on both.
 */
export const sendsThinkingOff = (model: string): boolean => model === CHEAP_MODEL;

export const CLAUDE_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Default", hint: "Your saved default model" },
  { key: "fable", label: "Fable", hint: "Most capable, ~2× limit burn", cliAlias: "fable", contextWindow: 1_000_000 },
  { key: "opus", label: "Opus", hint: "Best for everyday, complex tasks", cliAlias: "opus", contextWindow: 1_000_000 },
  { key: "sonnet", label: "Sonnet", hint: "Efficient for routine tasks", cliAlias: "sonnet", contextWindow: 1_000_000 },
  { key: "haiku", label: "Haiku", hint: "Fastest for quick answers", cliAlias: "haiku", contextWindow: 200_000 },
];

// The stops Claude Code's `--effort` flag and `/effort <x>` one-shot accept
// (session-only: "Set effort level to max (this session only)", no
// settings.json write).
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

// Every model here ran a `codex exec -m <id>` turn on a ChatGPT account
// (Codex 0.177.3, 2026-12-11), and OpenAI's /v1/models lists each one, so the
// Agents API lane offers the same set. Codex now refuses gpt-5.5, gpt-5.4,
// gpt-5.4-mini and gpt-5.3-codex-spark on a ChatGPT account.
export const CODEX_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Default", hint: "Your config.toml model" },
  { key: "gpt-6.3-astra", label: "GPT-6.3 Astra", hint: "Most capable for complex, demanding work", cliAlias: "gpt-6.3-astra" },
  { key: "gpt-6.2-sol", label: "GPT-6.2 Sol", hint: "Fast, go-to model for coding and everyday work", cliAlias: "gpt-6.2-sol" },
  { key: "gpt-6.2-astra", label: "GPT-6.2 Astra", hint: "Previous generation for complex work", cliAlias: "gpt-6.2-astra" },
  { key: "gpt-6.1-terra", label: "GPT-6.1 Terra", hint: "Efficient, strong at visual understanding and computer use", cliAlias: "gpt-6.1-terra" },
  { key: "gpt-6.1-sol", label: "GPT-6.1 Sol", hint: "Previous generation for coding and everyday work", cliAlias: "gpt-6.1-sol" },
  { key: "gpt-6-astra", label: "GPT-6 Astra", hint: "Older model for complex work", cliAlias: "gpt-6-astra" },
  { key: "gpt-6-sol", label: "GPT-6 Sol", hint: "Legacy model for coding and everyday work", cliAlias: "gpt-6-sol" },
  { key: "gpt-6-luna", label: "GPT-6 Luna", hint: "Fast and affordable for easier tasks", cliAlias: "gpt-6-luna" },
  { key: "gpt-5.6-sol", label: "GPT-5.6 Sol", hint: "Legacy agentic workhorse", cliAlias: "gpt-5.6-sol" },
  { key: "gpt-5.6-terra", label: "GPT-5.6 Terra", hint: "Legacy balanced agentic coding", cliAlias: "gpt-5.6-terra" },
  { key: "gpt-5.6-luna", label: "GPT-5.6 Luna", hint: "Legacy fast model for simpler tasks", cliAlias: "gpt-5.6-luna" },
];

export const CODEX_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;

// OpenCode addresses models as `provider/model` (its `-m` launch flag and the
// `providerID`/`modelID` pair every message stores). The picker offers "Default"
// (omit the flag; opencode uses its configured default) plus a small honest set
// of common frontier models across the providers opencode ships with. cliAlias is
// the full `provider/model` value passed to `opencode -m`. There is no scriptable
// mid-session model picker (the TUI's /models is interactive-only), so midSession
// is false — the model is chosen at launch and tracked from the transcript after.
export const OPENCODE_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Default", hint: "Your opencode configured model" },
  { key: "opus", label: "Claude Opus", hint: "Anthropic's most capable model", cliAlias: "anthropic/claude-opus-4-8" },
  { key: "sonnet", label: "Claude Sonnet", hint: "Efficient for routine tasks", cliAlias: "anthropic/claude-sonnet-5" },
  { key: "gpt-5", label: "GPT-5", hint: "OpenAI frontier model", cliAlias: "openai/gpt-5" },
  { key: "gemini", label: "Gemini 2.5 Pro", hint: "Google frontier model", cliAlias: "google/gemini-2.5-pro" },
];

// OpenCode has no codex-style reasoning-effort launch flag, so the effort list is
// empty and the picker shows no effort control.
export const OPENCODE_EFFORT_LEVELS = [] as const;

// pi addresses models as `provider/model` too (`--model`, fuzzy patterns accepted
// but we always pass the exact id). Curation comes from the live inventory; the
// static list is just the "Default" stop for devices that haven't reported one.
export const PI_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Default", hint: "pi's configured default model" },
];

// pi's `--thinking` levels map onto the effort slot (same launch-flag shape as
// codex's reasoning effort). "off" is a real stop, distinct from "default"
// (= omit the flag, pi decides).
export const PI_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

// Grok Build's baked-in catalog (default_models.json; `grok models` logged out
// prints exactly these two). Keys are the exact `-m` values — bare model ids,
// not `provider/model`, so grok is a STATIC client (isDynamicModelKey can never
// accept its keys). `grok-code-fast-1` is NOT in the catalog (it appears only in
// a slash-command parse test upstream) — deliberately absent.
export const GROK_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Default", hint: "Your grok configured model" },
  { key: "grok-4.6", label: "Grok 4.6", hint: "Default frontier model, 500k context", cliAlias: "grok-4.6", contextWindow: 500_000 },
  { key: "grok-4.5", label: "Grok 4.5", hint: "Previous generation", cliAlias: "grok-4.5" },
];

// cursor-agent's `--model` ids (`cursor-agent --list-models`, v2026.09.28) for a
// local launch, and Cursor Cloud Agents for a remote one. Cloud keys are
// `cloud` (the account's default model) or `cloud:<id>` with an id from the
// Cloud Agents API's GET /v1/models; the two catalogs differ, so a cloud
// option never reaches the local `--model` flag (cloudAgentModel in cloudAgents.ts).
export const CURSOR_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Auto", hint: "Cursor picks the model, on this machine" },
  { key: "composer-2.5", label: "Composer 2.5", hint: "Cursor's own coding model", cliAlias: "composer-2.5" },
  { key: "claude-opus-5-thinking-high", label: "Opus 5", hint: "Claude Opus 5, thinking", cliAlias: "claude-opus-5-thinking-high" },
  { key: "gpt-5.6-sol-high", label: "GPT-5.6 Sol", hint: "GPT-5.6 Sol, high effort", cliAlias: "gpt-5.6-sol-high" },
  { key: "cloud", label: "Cloud · Auto", hint: "Cursor Cloud Agent on this repo's GitHub branch", cliAlias: "cloud" },
  { key: "cloud:composer-2.5", label: "Cloud · Composer 2.5", hint: "Cursor Cloud Agent", cliAlias: "cloud:composer-2.5" },
  { key: "cloud:claude-opus-5-5", label: "Cloud · Opus 5.5", hint: "Cursor Cloud Agent", cliAlias: "cloud:claude-opus-5-5" },
  { key: "cloud:gpt-5.6-sol", label: "Cloud · GPT-5.6 Sol", hint: "Cursor Cloud Agent", cliAlias: "cloud:gpt-5.6-sol" },
];

// `--reasoning-effort` (alias `--effort`) accepts none|minimal|low|medium|high|
// xhigh|max as a serde enum, but the per-model menus offer only the model's own
// list: grok-4.6 low|medium|high|xhigh, grok-4.5 low|medium|high (default high
// for both). The picker is per-agent, not per-model, so it offers the UNION of
// the shipped models' menus (same compromise as codex); "default" (= omit the
// flag) comes from launchRailOptions. Verified: the CLI accepts any effort
// string at flag-parse time (validation is post-login), so xhigh on grok-4.5
// cannot hard-error at launch.
export const GROK_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;

// Muse's `--model` takes a Meta model id for non-echo providers. The only id
// observed live is the session log's own `run_model` record
// (`muse-spark-1.3-contributor` on CLI 1.3.0); there is no `muse models`
// listing to curate from, so the static list is Default plus that one id.
// Keys are bare model ids, not `provider/model`, so muse is a STATIC client
// (isDynamicModelKey can never accept its keys) — same shape as grok.
export const MUSE_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Default", hint: "Your muse configured model" },
  { key: "muse-spark-1.3-contributor", label: "Muse Spark 1.3", hint: "Meta frontier model", cliAlias: "muse-spark-1.3-contributor" },
];

// `--reasoning-effort` accepts none|minimal|low|medium|high|xhigh|max|ultra
// (`muse --help`, default high). "default" (= omit the flag) comes from
// launchRailOptions. The TUI's model/effort menus are interactive-only, so
// both are launch-time flags tracked from the transcript after (run_model).
export const MUSE_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

// Antigravity CLI's `--model` takes the base model id and `--effort` the
// level, and the transcript records the pair joined (`--model gemini-4-neon
// --effort low` ran as `gemini-4-neon-low`; verified on agy 1.6.3, 2026-12-23).
// Curated fallback + labels/hints/context windows for the models `agy models`
// publishes; live device inventories (`dynamic: "bare"`) override the order and
// membership per account/plan while reusing these curated labels and metadata.
// Context windows are set only where Antigravity documents them (512K for Neon
// and Helium, https://antigravity.google/docs/models.md).
export const ANTIGRAVITY_MODEL_OPTIONS: ModelOption[] = [
  { key: "default", label: "Default", hint: "Your Antigravity configured model" },
  { key: "gemini-4-neon", label: "Gemini 4 Neon", hint: "Flagship Gemini reasoning model", cliAlias: "gemini-4-neon", contextWindow: 512_000 },
  { key: "gemini-4-carbon", label: "Gemini 4 Carbon", hint: "Frontier Gemini reasoning model", cliAlias: "gemini-4-carbon" },
  { key: "gemini-helium", label: "Gemini Helium", hint: "Fast, high-efficiency model for coding and subagents", cliAlias: "gemini-helium", contextWindow: 512_000 },
  { key: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", hint: "Compact Gemini model available on all plans", cliAlias: "gemini-4-hydrogen" },
  { key: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", hint: "Gemini 4 Neon planner with fast executor", cliAlias: "gemini-pro-orchestrator-neon" },
  { key: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", hint: "Gemini 4 Carbon planner with fast executor", cliAlias: "gemini-pro-orchestrator" },
  { key: "claude-opus-5-5", label: "Claude Opus 5.5", hint: "Anthropic flagship model via Antigravity", cliAlias: "claude-opus-5-5" },
  { key: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", hint: "Balanced Anthropic model via Antigravity", cliAlias: "claude-sonnet-5-5" },
];

// `--effort` (agy --help: none|low|medium|high|xhigh|max). The adjustable
// models publish low..high, and Neon/Helium/Hydrogen add xhigh; per-model
// clamping lives in agyEffortForModel so picking xhigh on a high-capped model
// or any effort on Orchestrator never crashes a launch.
export const ANTIGRAVITY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;

// ---------------------------------------------------------------------------
// Dynamic model inventory (opencode / pi)
//
// Aggregator clients expose hundreds of `provider/model` ids whose availability
// is a per-device fact (which API keys / logins exist there). The daemon
// collects each client's own listing (`opencode models`, `pi --list-models`),
// heartbeats it up only when it changes, and the pickers render from it. The
// wire key for such a model IS the `provider/model` string — findModelOption
// synthesizes the option, so web display, convex dispatch validation, and the
// daemon's launch flags all accept it without any per-layer allowlist.
// ---------------------------------------------------------------------------

/** Per-device model inventory, heartbeat-reported and stored on the devices row.
 *  Entries are `provider/model` ids from each client's listing command. */
export interface DeviceModelInventory {
  /** Stable hash of `clients` — the daemon resends and the server rewrites only
   *  when it changes. */
  hash: string;
  collected_at: number;
  /** opencode and pi list `provider/model` ids; antigravity lists the base
   *  ids of `agy models` (gemini-3.8-flash, claude-opus-4-6-thinking). */
  clients: { opencode?: string[]; pi?: string[]; antigravity?: string[] };
}

/** Claude Code aliases whose backing model a provider profile can replace. */
export const CLAUDE_PROVIDER_MODEL_ALIASES = ["default", "opus", "sonnet", "haiku"] as const;
export type ClaudeProviderModelAlias = (typeof CLAUDE_PROVIDER_MODEL_ALIASES)[number];

/** One launchable model behind a machine-local Claude provider profile. */
export interface ClaudeProviderModel {
  /** The exact model id used for selection, never an alias resolved by the UI. */
  id: string;
  /** Optional label from settings. Readers fall back to `id` when absent. */
  name?: string;
  /** Every alias that resolves to this id. Empty for an extra picker option. */
  aliases: ClaudeProviderModelAlias[];
}

/** Public metadata about a Claude config dir with a provider endpoint configured.
 *  Credentials, the endpoint, and the dir's path never enter this shape. */
export interface ClaudeProviderProfile {
  /** Config dir basename without its leading dot, for example `claude-go`. */
  id: string;
  models: ClaudeProviderModel[];
}

/** Separate from DeviceModelInventory so an older heartbeat route can ignore the
 *  whole optional field without rejecting the legacy model inventory. */
export interface DeviceClaudeProfileInventory {
  /** Change detector for `profiles`: the daemon's over what it sent, the
   *  server's over what it stored. */
  hash: string;
  collected_at: number;
  profiles: ClaudeProviderProfile[];
  /** The reporting daemon can start a session under one of these profiles.
   *  Absent from a daemon that only reports them, which would ignore the
   *  profile on a launch and run the default account. */
  can_launch?: boolean;
  /** The daemon reads a session's profile from the server at every launch and
   *  honors the one a resume carries, so a session can gain, change or lose a
   *  profile after it started (and move between machines under one). Absent
   *  from an older daemon, which keeps trusting what it heard at its first launch. */
  live_profile?: boolean;
}

export const MAX_CLAUDE_PROVIDER_PROFILES = 16;
export const MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE = 64;

const CLAUDE_PROVIDER_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Neither admits "@", which credentials in a URL or user@host need.
const CLAUDE_PROVIDER_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,119}$/;
const CLAUDE_PROVIDER_MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+:()/-]{0,79}$/;
/** A URL or an empty path segment ("//" covers "://"), or an ARN with its
 *  account id and region: the charsets above would let these leave the machine. */
const CLAUDE_PROVIDER_UNSAFE_VALUE_RE = /\/\/|^arn:/i;

export function isClaudeProviderProfileId(id: string): boolean {
  return CLAUDE_PROVIDER_PROFILE_ID_RE.test(id);
}

/** Bare and provider-format model ids, with the same conservative charset and
 *  length discipline as dynamic model keys. */
export function isClaudeProviderModelId(id: string): boolean {
  return CLAUDE_PROVIDER_MODEL_ID_RE.test(id) && !CLAUDE_PROVIDER_UNSAFE_VALUE_RE.test(id) && !id.split("/").some((s) => /^\.+$/.test(s));
}

export function isClaudeProviderModelName(name: string): boolean {
  return CLAUDE_PROVIDER_MODEL_NAME_RE.test(name) && !CLAUDE_PROVIDER_UNSAFE_VALUE_RE.test(name);
}

/** A bare model id from a client's own catalog listing (`agy models`). Same
 *  charset discipline as the path shape: a subset of the daemon's SAFE_ARG_RE. */
const BARE_MODEL_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;

/** Which key shape a dynamic client's inventory uses. */
export type DynamicKeyShape = "path" | "bare";

/** Whether `key` is a well-formed dynamic model key of the given shape. */
export function isDynamicKeyOfShape(key: string, shape: DynamicKeyShape): boolean {
  return shape === "bare" ? BARE_MODEL_KEY_RE.test(key) : isDynamicModelKey(key);
}

const AGY_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/;

/**
 * `agy models` ids as the picker's base models. agy lists one row per model
 * and effort (gemini-3.8-flash-high, -medium, -low) and takes them apart at
 * launch (`--model gemini-3.8-flash --effort high`), so a row whose suffix is
 * an effort level becomes its base id. A row standing alone
 * (claude-sonnet-4-6, gpt-oss-120b-medium) keeps its whole id, because agy
 * refuses --effort on it. Order is the listing's, best first.
 */
export function agyBaseModelIds(ids: string[]): string[] {
  const bases = ids.map((id) => id.replace(AGY_EFFORT_SUFFIX_RE, ""));
  const count = new Map<string, number>();
  for (const b of bases) count.set(b, (count.get(b) ?? 0) + 1);
  const out: string[] = [];
  ids.forEach((id, i) => {
    const pick = count.get(bases[i])! > 1 ? bases[i] : id;
    if (!out.includes(pick)) out.push(pick);
  });
  return out;
}

/** Whether agy takes `--effort` with this model (measured on agy 1.6.3):
 *  - Adjustable Gemini models (`gemini-4-neon`, `gemini-4-carbon`,
 *    `gemini-helium`, `gemini-4-hydrogen`, legacy `gemini-3.8-flash`, etc.)
 *    and versioned Claude 5+ models (`claude-opus-5-5`, `claude-sonnet-5-5`)
 *    accept `--effort`.
 *  - Orchestrator presets (`gemini-pro-orchestrator*`), legacy Claude 4 rows
 *    (`claude-sonnet-4-6`, `claude-opus-4-6-thinking`), and GPT-OSS rows
 *    refuse `--effort` at launch ("--effort is not supported for model …").
 *  - Omitting `--model` lets agy's own default model decide (adjustable). */
export function agyModelTakesEffort(model: string | undefined): boolean {
  if (!model) return true;
  if (model.includes("orchestrator") || model.endsWith("-thinking")) return false;
  if (model.startsWith("gemini-")) return true;
  if (/^claude-(?:opus|sonnet|haiku)-(?:[5-9]|\d{2,})\b/.test(model)) return true;
  return false;
}

/** Whether this adjustable agy model supports `xhigh` (measured on agy 1.6.3:
 *  Gemini Neon, Helium, and Hydrogen publish `-xhigh`; Gemini Carbon and
 *  Claude Opus/Sonnet 5.5 cap at `high` and hard-error on `--effort xhigh`).
 *  When `model` is omitted (`undefined`), agy validates `--effort` against the
 *  saved `settings.json` model, which may cap at `high` — so `undefined` returns
 *  false unless the caller knows the saved label allows `xhigh`. */
export function agyModelSupportsXhigh(model: string | undefined): boolean {
  return model === "gemini-4-neon" || model === "gemini-helium" || model === "gemini-4-hydrogen";
}

/** Whether a saved `settings.json` display label (e.g. `"Gemini Neon (High)"`,
 *  `"Orchestrator (Neon)"`, `"Claude Opus 5.5 (Medium)"`) accepts `--effort`
 *  and whether it accepts `xhigh`. */
export function agySettingsLabelEffortCaps(label: string | undefined): { adjustable: boolean; xhigh: boolean } | null {
  if (!label) return null;
  const lower = label.toLowerCase();
  if (lower.includes("orchestrator") || lower.includes("(thinking)") || lower.includes("gpt-oss")) {
    return { adjustable: false, xhigh: false };
  }
  const xhigh = lower.includes("neon") || lower.includes("helium") || lower.includes("hydrogen");
  return { adjustable: true, xhigh };
}

/** The `--effort` value safe to pass to `agy` for `model`, or undefined when
 *  `model` refuses `--effort` or `effort` is not an Antigravity level. Clamps
 *  `xhigh` → `high` on models that cap at `high` (or when `model` is omitted
 *  and the saved `settings.json` label is unknown or high-capped). Passing
 *  `settingsModelLabel` lets no-`--model` launches also omit `--effort` when
 *  `settings.json` is set to a non-adjustable model like Orchestrator. */
export function agyEffortForModel(
  model: string | undefined,
  effort: string | undefined,
  settingsModelLabel?: string,
): string | undefined {
  if (!effort || !(ANTIGRAVITY_EFFORT_LEVELS as readonly string[]).includes(effort)) return undefined;
  if (model) {
    if (!agyModelTakesEffort(model)) return undefined;
    if (effort === "xhigh" && !agyModelSupportsXhigh(model)) return "high";
    return effort;
  }
  const saved = agySettingsLabelEffortCaps(settingsModelLabel);
  if (saved) {
    if (!saved.adjustable) return undefined;
    if (effort === "xhigh" && !saved.xhigh) return "high";
    return effort;
  }
  return effort === "xhigh" ? "high" : effort;
}

// Conservative shape for a dynamic model key: `provider/model` (aggregators nest,
// e.g. openrouter/anthropic/claude-sonnet-5). The charset is a subset of the
// daemon's SAFE_ARG_RE launch-arg allowlist, so a synthesized cliAlias can never
// smuggle shell metacharacters into the tmux launch line.
const DYNAMIC_MODEL_KEY_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-zA-Z0-9._:@-]+)+$/;

export function isDynamicModelKey(key: string): boolean {
  return (
    key.length <= 120 &&
    DYNAMIC_MODEL_KEY_RE.test(key) &&
    // No dot-only segments — the key never touches a filesystem, but a
    // traversal-shaped id has no business round-tripping as a model either.
    !key.split("/").some((s) => /^\.+$/.test(s))
  );
}

const MODEL_WORD_CASING: Record<string, string> = {
  gpt: "GPT", glm: "GLM", ai: "AI", llm: "LLM", deepseek: "DeepSeek",
  qwen: "Qwen", oss: "OSS", tts: "TTS", vl: "VL",
};

/** "claude-sonnet-5" → "Claude Sonnet 5", "gpt-5.2" → "GPT 5.2",
 * "claude-haiku-4-5-20251001" → "Claude Haiku 4.5" (dash version runs join with
 * dots, date pins drop from the label — the key keeps the exact id). */
export function prettifyModelId(id: string): string {
  const words = id.split(/[-\s]+/).filter((w) => !/^\d{8}$/.test(w));
  const merged: string[] = [];
  for (const w of words) {
    if (/^\d+$/.test(w) && /^\d+(\.\d+)*$/.test(merged[merged.length - 1] ?? "")) {
      merged[merged.length - 1] += `.${w}`;
    } else {
      merged.push(w);
    }
  }
  return merged
    // A parameter count ("120b") reads as "120B".
    .map((w) => MODEL_WORD_CASING[w.toLowerCase()] ?? (/^\d+b$/.test(w) ? w.toUpperCase() : /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/** Synthesize the picker/dispatch/launch option for a `provider/model` key. */
export function dynamicModelOption(key: string): ModelOption {
  const segments = key.split("/");
  return {
    key,
    label: prettifyModelId(segments[segments.length - 1]),
    ...(segments.length > 1 ? { hint: `via ${segments.slice(0, -1).join("/")}` } : {}),
    cliAlias: key,
  };
}

// Featured families for the picker head: matched against the live inventory so
// the shortlist tracks what the device can actually run. Within a family the
// best id wins: direct provider over aggregator (fewer path segments), then
// highest embedded version. Ids with pin/variant suffixes (@date, :free, -fast)
// never make the head — they stay reachable through search.
const FEATURED_MODEL_FAMILIES: { match: RegExp }[] = [
  { match: /(^|\/)claude-sonnet[-.\d]*$/ },
  { match: /(^|\/)claude-opus[-.\d]*$/ },
  { match: /(^|\/)claude-haiku[-.\d]*$/ },
  { match: /(^|\/)gpt[-.\d]+$/ },
  { match: /(^|\/)gemini[-.\d]*(-pro)?$/ },
];

/** Numeric version tokens of the model segment, for descending comparison.
 * Date pins (8-digit tokens) are ignored so "claude-sonnet-4-20250514" ranks as
 * version [4], below "claude-sonnet-4-5" ([4,5]). */
function versionScore(id: string): number[] {
  const tail = id.split("/").pop() ?? id;
  const tokens: string[] = tail.match(/\d+/g) ?? [];
  return tokens.filter((t) => t.length < 8).map(Number);
}

function compareVersionDesc(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (b[i] ?? -1) - (a[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/** The curated head of a dynamic picker: best available id per featured family. */
export function featuredModelOptions(inventory: string[], shape: DynamicKeyShape = "path", curated: ModelOption[] = []): ModelOption[] {
  // A bare catalog (`agy models`) is the account's whole menu, a handful of
  // ids: every one is featured, in the listing's order, under the curated
  // label where the client has one.
  if (shape === "bare") {
    return inventory
      .filter((id) => isDynamicKeyOfShape(id, "bare"))
      .map((id) => curated.find((m) => m.key === id) ?? dynamicModelOption(id));
  }
  const clean = inventory.filter((id) => isDynamicModelKey(id) && !/[@:]|-fast$|-latest$/.test(id));
  const out: ModelOption[] = [];
  for (const family of FEATURED_MODEL_FAMILIES) {
    const best = clean
      .filter((id) => family.match.test(id))
      .sort((a, b) => {
        const depth = a.split("/").length - b.split("/").length;
        if (depth !== 0) return depth;
        const version = compareVersionDesc(versionScore(a), versionScore(b));
        if (version !== 0) return version;
        // Equal version: the shorter id wins (undated over date-pinned,
        // "google/…" over "google-vertex/…").
        return a.length - b.length || a.localeCompare(b);
      })[0];
    if (best && !out.some((o) => o.key === best)) out.push(dynamicModelOption(best));
  }
  return out;
}

// The per-client model config (AGENT_MODEL_CONFIG) and the model helpers
// (modelAgentKey / findModelOption / modelOptionKey) now live in ./agentClients
// alongside the client registry they read from. This file holds only the raw
// option arrays so the module graph stays acyclic (agentClients imports these;
// this file imports nothing back). They remain re-exported from
// @codecast/shared/contracts, so consumers are unaffected.
