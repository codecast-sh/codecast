// `cast vault` (docs/architecture/vault.md): the team's keys, logins and
// files, for agents. Values come in through a hidden prompt, stdin, a file or
// the environment, never argv, and go out substituted where they are needed
// (`run`), or on stdout for a pipe (`get`, `env`, `otp`). Every read names the
// calling session so the audit trail says which agent used what.
//
// Routes: /cli/vault/* in http.ts (convex/secrets.ts). Writes name their
// workspace (--team, else inside a session its own, else at a person's shell
// the repo profile's, the active team or personal: writeWorkspace.ts); the
// server refuses a write that names none.
import * as fs from "node:fs";
import * as path from "node:path";
import { Option, type Command } from "commander";
import { apiPost, type PublishDeps } from "../castApi.js";
import { fmt } from "../colors.js";
import { commandGroup } from "../commandGroupLookup.js";
import { JSON_OPTION, ago, collect, emit, fail } from "../externalDataCli.js";
import { promptHiddenSecret } from "../hiddenSecret.js";
import { loadWorkspaceRoster, resolveWorkspaceForWrite, workspaceLabel } from "../resolveWorkspace.js";
import { workspaceForWrite } from "../writeWorkspace.js";
import { readStdinBody } from "../sendBody.js";
import { askLine, askYesNo } from "../terminalAsk.js";
import {
  SECRET_HEALTH_DAYS,
  SECRET_KINDS,
  SECRET_VERSION_TTL_MS,
  DAY_MS,
  envFor,
  payloadFingerprint,
  pendingRequestLine,
  secretHealth,
  secretEnvProblem,
  secretNameProblem,
  validatePayload,
  type LoginPayload,
  type SecretKind,
  type SecretMeta,
  type SecretPayload,
  type SecretReadPurpose,
  type SecretVersionMeta,
} from "@codecast/shared/contracts/secrets";
import { argsAfterGroup, filesCommandFor, splitRunArgs } from "./argv.js";
import {
  CLEARABLE,
  GET_FIELDS,
  OTP_MIN_SECONDS,
  defaultField,
  exportLines,
  fieldValue,
  freshTotp,
  getFieldRefusal,
  materialize,
  readPayload,
  runWith,
  seedOnlyRotate,
  validateLoginChange,
  type GetField,
  type ReadSecret,
  type ValueIO,
  type ValueOptions,
} from "./inject.js";
import { NEEDS_APPROVAL_EXIT, WHY_OPTION, exitForApproval, isNeedsApproval } from "./approval.js";
import { envFromFiles, readEnvFiles, referencedSecrets, unresolvedRefs } from "./envFile.js";
import { envToSecret, planProjectRead, preferredWorkspace, projectVault, unfilledGaps, varsBySecret, type VaultGap, type VaultMap } from "./projectMap.js";
import { refreshDaemonRedaction } from "./redactionSource.js";
import { refuseNewSecretFlags, renewRequest } from "./renewRequest.js";
import { formatSecretLine, formatShow, formatVersions, pickVersion, unmappedLines, type SecretEvent } from "./format.js";
import { accessJson, formatAccess, formatAdminsOnly, onlyFor, restrictedAccess, teamPeople, type AdminsOnlyPreview } from "./access.js";

const WRITE_TEAM_OPTION = ["--team <name|id|personal>", "Where it goes (default: this session's own; in your own shell the repo profile's team, else your active team, else personal)"] as const;
/** --team on a verb over secrets you already hold: one workspace's, for a name two workspaces share. */
const READ_TEAM_OPTION = ["--team <name|id|personal>", "The secret in that workspace (personal: yours alone), for a name more than one holds"] as const;
const PERSONAL_OPTION = ["--personal", "The same as --team personal"] as const;
type WorkspacePick = { team?: string; personal?: boolean };
const ONLY_OPTION = ["--only <who>", "Only these people can use it: @handle or name, comma-separated (cast teams members lists them); you keep manage. Groups are given access on the Vault page"] as const;
/** Ask first's exit, as every read verb's help states it. */
const ASK_FIRST_EXIT = `  ${NEEDS_APPROVAL_EXIT}  Ask first: a secret marked Ask first has no approval for this session yet. Nothing was read; stderr names the decision. End your turn dormant on it and run this again once the answer wakes you`;
/** get, env and otp: their output is the value, so every refusal is an exit code and a sentence on stderr. */
const READ_EXITS = `Exit codes:\n  0  printed\n  1  refused and nothing printed; the reason is on stderr\n${ASK_FIRST_EXIT}`;
/** What run puts in a command's env, by kind (envFor); add and run both say it. */
const RUN_VARS_HELP =
  "What run sets, by kind (cast vault show names a secret's vars; they are set when it is stored, with cast vault add --env):\n" +
  "  key     its stored vars, else its name in capitals: stripe-test fills STRIPE_TEST\n" +
  "  login   NAME_USERNAME and NAME_PASSWORD; with stored vars, one name gets the password, two get username then password\n" +
  "  file    the path of a 0600 temp file holding the content, in its stored var, else NAME_FILE; removed when the command exits\n" +
  "  signin  nothing: cast browser open loads it\n" +
  "run itself takes no --env. For a var name of your own, name it in an env file:\n" +
  "  cast vault run --env-file <(echo STRIPE_KEY=vault://stripe-test) -- npm test";
/** How a project names its secrets for run and env with no names. */
const PROJECT_MAP_HELP =
  "With no names, it reads this repo's [vault] in .codecast/workspace.toml: ENV_VAR = \"secret-name\" lines, or ENV_VAR = { secret = \"secret-name\", required = true }. " +
  "A mapped secret the Vault lacks is skipped with its fix on stderr, unless it is required, which stops the command first. " +
  "Named secrets fill their own vars plus any [vault] var mapped to them. " +
  "A login maps its password and a file its temp path; for the username, use an env file line USER=vault://<name>/username (cast vault run --env-file).";
const KEEP_DAYS = SECRET_VERSION_TTL_MS / DAY_MS;
const cwd = () => process.env.CODECAST_CWD || process.cwd();
/** A login with 2FA and no terminal: the password and the setup key as two stdin lines (or the key from --totp-from-env). */
const totpExample = (verb: string) => `Example: printf '%s\\n%s\\n' "$PW" "$SEED" | cast vault ${verb} --totp`;
/** A verb's one-line summary, and its help: the summary followed by `rest`. */
const helpText = (cmd: Command, summary: string, rest = "") => cmd.summary(summary).description(summary + rest);
/** The full argv of this run, for the verbs that read past commander (run, the Files guard). */
const rawArgsOf = (vault: Command): string[] => (vault.parent as any)?.rawArgs ?? [];

/**
 * Values from this terminal. Piped stdin is read once: line by line for a
 * login's hidden prompts, whole for a key (which must be one line) and byte for
 * byte for a file secret (a PEM keeps its final newline).
 */
export function terminalIO(tty: boolean = !!process.stdin.isTTY, readStdin: () => string = () => fs.readFileSync(0, "utf-8")): ValueIO {
  return {
    tty,
    hidden: async (prompts) => {
      if (!tty) {
        const lines = readStdinBody(readStdin).split("\n");
        return prompts.map((_, i) => (lines[i] ?? "").trim());
      }
      const out: string[] = [];
      for (const p of prompts) out.push(await promptHiddenSecret(p));
      return out;
    },
    ask: askLine,
    stdin: readStdin,
    env: process.env,
    readFile: (p) => fs.readFileSync(p, "utf-8"),
  };
}

/** The session this command runs in, so the backend can name it in the audit trail. */
function conversationOf(deps: PublishDeps): { conversation?: string } {
  const id = deps.detectCurrentSessionId();
  return id ? { conversation: id } : {};
}

/** Where a write lands, resolved the way every CLI write resolves, then said out loud. */
async function writeWhere(deps: PublishDeps, team: string | undefined): Promise<{ body: { team_id: string } | { personal: true }; label: string }> {
  try {
    const { ws } = await workspaceForWrite(deps, team, { profile: true });
    return { body: ws.kind === "team" ? { team_id: ws.teamId } : { personal: true }, label: workspaceLabel(ws) };
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** The workspace --team or --personal names, as the key a secret row carries, or null when neither is given. */
async function pickedWorkspace(deps: PublishDeps, o: WorkspacePick): Promise<{ key: string; label: string; flag: string } | null> {
  const team = o.personal ? "personal" : o.team;
  if (!team) return null;
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  try {
    const ws = resolveWorkspaceForWrite(roster, team);
    // The personal key is user:<id>; a roster without the id still matches any personal row.
    const key = ws.kind === "team" ? `team:${ws.teamId}` : `user:${roster.userId ?? ""}`;
    return { key, label: workspaceLabel(ws), flag: ws.kind === "team" ? `--team ${team}` : "--personal" };
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

const inWorkspace = (s: Pick<SecretMeta, "workspace">, key: string) => (key === "user:" ? s.workspace.startsWith("user:") : s.workspace === key);

/** A name pinned to the workspace --team or --personal names, as its short id; any other ref as given. */
async function pinRef(deps: PublishDeps, ref: string, o: WorkspacePick): Promise<string> {
  const ws = await pickedWorkspace(deps, o);
  if (!ws || /^sec-\d+$/i.test(ref.trim())) return ref;
  const all: SecretMeta[] = await apiPost(deps, "/cli/vault/list", {}, { read: true });
  const hit = all.find((r) => r.name === ref.trim() && inWorkspace(r, ws.key));
  if (!hit) fail(`No secret ${ref} in ${ws.label}: cast vault ls ${ws.flag} lists that workspace's`);
  return hit.short_id;
}

/** What `cast vault ls` keeps: a word over name, short id, vars, sites and note; a kind; ready only; one workspace. */
export function filterSecrets(rows: SecretMeta[], f: { query?: string; kind?: string; ready?: boolean; workspace?: string }): SecretMeta[] {
  const q = f.query?.trim().toLowerCase();
  return rows.filter((r) =>
    (!q || [r.name, r.short_id, r.note ?? "", ...(r.env ?? []), ...(r.sites ?? [])].some((t) => t.toLowerCase().includes(q))) &&
    (!f.kind || r.kind === f.kind) &&
    (!f.ready || r.status === "ready") &&
    (!f.workspace || inWorkspace(r, f.workspace)));
}

/**
 * The values, or (Ask first) the decision to wait on and exit
 * NEEDS_APPROVAL_EXIT, having read nothing. Before a value goes anywhere, this
 * machine's daemon takes the Vault's current values into redaction, so one
 * stored or rotated a moment ago is already redacted where the output lands.
 */
export async function readSecrets(deps: PublishDeps, refs: string[], purpose: SecretReadPurpose, why?: string): Promise<ReadSecret[]> {
  const prefer = await preferredWorkspace(deps);
  const res = await apiPost(deps, "/cli/vault/read", { refs, purpose, ...(why ? { why } : {}), ...(prefer ? { prefer } : {}), ...conversationOf(deps) });
  if (isNeedsApproval(res)) exitForApproval(res, why);
  await refreshDaemonRedaction();
  return res.secrets;
}

/** `--yes`, else a yes on a terminal; off one, `refusal` (which names the --yes command) and exit 1. */
async function confirmed(o: { yes?: boolean }, ask: string, refusal: string): Promise<boolean> {
  if (o.yes) return true;
  if (!process.stdin.isTTY) fail(refusal);
  return askYesNo(`${ask} [y/N] `);
}

/** This checkout's [vault], with a broken manifest reported as the line it names. */
function projectMap(): VaultMap | null {
  try {
    return projectVault(cwd());
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * What `run` and `env` read: the names given and `referenced` (the vault://
 * secrets of the env files given, which may be none); with no names, the
 * ready part of the project's [vault] map (planProjectRead) instead. Each gap
 * in the map is reported (reportGaps) before any read. `project` goes to
 * materialize either way (names win there). With nothing to read, a refusal
 * that shows the form.
 */
async function refsFor(
  deps: PublishDeps,
  o: { names: string[]; example: string; referenced?: string[]; files: boolean; listMetas: () => Promise<SecretMeta[]> },
): Promise<{ refs: string[]; project: VaultMap | null }> {
  const project = projectMap();
  if (!o.names.length && !project && !o.referenced) fail(`Name the secrets, or map them in .codecast/workspace.toml under [vault]: ${o.example}`);
  let fromMap: string[] = [];
  if (project && !o.names.length) {
    const plan = planProjectRead(project, await o.listMetas(), await preferredWorkspace(deps), { files: o.files });
    reportGaps(plan.gaps);
    fromMap = plan.read;
  }
  return { refs: [...new Set([...o.names, ...fromMap, ...(o.referenced ?? [])])], project };
}

/** Each gap's fix on stderr, and the command goes on without it; a required one stops it first, after `cleanup`. */
function reportGaps(gaps: VaultGap[], cleanup?: () => void): void {
  const blocking = gaps.filter((g) => g.required);
  if (blocking.length) {
    cleanup?.();
    fail(`Required in [vault], so nothing ran:\n${blocking.map((g) => g.line).join("\n")}`);
  }
  for (const gap of gaps) console.error(fmt.muted(`${gap.line}. Going without it`));
}

/** One /cli/vault/list per command, however many checks ask for it. */
export function metasOnce(deps: PublishDeps): () => Promise<SecretMeta[]> {
  let metas: Promise<SecretMeta[]> | undefined;
  return () => (metas ??= apiPost(deps, "/cli/vault/list", {}, { read: true }));
}

async function payloadFor(kind: SecretKind, o: ValueOptions, opts: Parameters<typeof readPayload>[3] = {}): Promise<SecretPayload> {
  let raw: SecretPayload;
  try {
    raw = await readPayload(kind, o, terminalIO(), opts);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const checked = opts.rotate && kind === "login" ? validateLoginChange(raw as LoginPayload) : validatePayload(kind, raw);
  if ("error" in checked) fail(checked.error);
  return checked.payload;
}

/** materialize, a refusal (a reserved env name, two secrets for one var) said as the sentence it is. */
function materialized(...args: Parameters<typeof materialize>): ReturnType<typeof materialize> {
  try {
    return materialize(...args);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

const valueOptions = (cmd: Command) =>
  cmd
    .option("--username <name>", "A login's username (not secret, so a flag)")
    .option("--totp", "A login's 2FA: the setup key or otpauth:// link from a hidden prompt, or piped as the line after the password")
    .option("--totp-from-env <VAR>", "A login's 2FA setup key or otpauth:// link from this environment variable")
    .option("--file <path>", "A file secret's content, read from this path")
    .option("--from-env <VAR>", "Take the value (a login's password) from this environment variable");

const kindOf = (raw: string | undefined, allowed: readonly SecretKind[]): SecretKind => {
  const kind = (raw ?? "key") as SecretKind;
  if (!allowed.includes(kind)) fail(`--kind takes ${allowed.join(", ")}`);
  return kind;
};

// ── Lines ───────────────────────────────────────────────────────────────────

async function scopeNamer(deps: PublishDeps, rows: SecretMeta[]): Promise<(s: SecretMeta) => string> {
  if (!rows.some((r) => r.workspace.startsWith("team:"))) return () => "personal";
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  const names = new Map(roster.teams.map((t) => [t._id, t.name]));
  return (s) => (s.workspace.startsWith("team:") ? names.get(s.team_id ?? "") || "team" : "personal");
}

/** One secret's workspace as a person names it: its team's name, or personal. */
const scopeOf = async (deps: PublishDeps, s: SecretMeta): Promise<string> => (await scopeNamer(deps, [s]))(s);


// ── Registration ────────────────────────────────────────────────────────────

export function registerVaultCommand(program: Command, deps: PublishDeps): void {
  const filesGuard = () => {
    const files = filesCommandFor(argsAfterGroup((program as any).rawArgs ?? []));
    if (files) fail(`Files moved: ${files}`);
  };
  const list = listAction(deps);

  const vault = program
    .command("vault")
    .alias("secrets")
    .description(commandGroup("vault").description)
    .argument("[args...]")
    // The old Files verbs carry their own flags (mirror --on); they reach filesGuard, not a parse error.
    // No options here: commander hands a parent's option to the parent even
    // after a verb, so `cast vault ls --json` would lose its --json.
    .allowUnknownOption()
    .hook("preSubcommand", filesGuard)
    .action(async (args: string[]) => {
      filesGuard();
      const rest = args.filter((a) => a !== "--json");
      if (rest.length) fail(`No vault verb "${rest[0]}": cast vault --help lists them, and cast vault ls ${rest[0]} finds a secret by name`);
      await list(undefined, { json: rest.length < args.length });
    });

  registerListVerb(vault, list);
  registerWriteVerbs(vault, deps);
  registerReadVerbs(vault, deps);
  registerRequestVerbs(vault, deps);
  registerManageVerbs(vault, deps);
  // Commander 12 drops arguments past the last declared one without a word, so
  // `cast vault request show sec-406` would ask for a secret named "show".
  for (const verb of vault.commands) {
    if (!verb.registeredArguments.some((a) => a.variadic)) verb.allowExcessArguments(false);
  }
}

function listAction(deps: PublishDeps) {
  return async (query: string | undefined, o: WorkspacePick & { json?: boolean; stale?: boolean; kind?: string; ready?: boolean }) => {
    if (o.kind) kindOf(o.kind, SECRET_KINDS);
    const ws = await pickedWorkspace(deps, o);
    const all: SecretMeta[] = await apiPost(deps, "/cli/vault/list", {}, { read: true });
    const now = Date.now();
    const filtering = !!(query || o.kind || o.ready || ws);
    const kept = filterSecrets(all, { query, kind: o.kind, ready: o.ready, workspace: ws?.key });
    // Locked rows (restricted to others) last: a reader looks for what they can use first.
    const rows = (o.stale ? kept.filter((r) => secretHealth(r, now)) : kept).sort((a, b) => Number(a.status === "locked") - Number(b.status === "locked"));
    const map = projectMap();
    const uses = map ? varsBySecret(map) : new Map<string, string[]>();
    if (o.json) {
      return emit(true, rows.map((r) => {
        const health = secretHealth(r, now);
        return { ...r, ...(uses.has(r.name) ? { project_env: uses.get(r.name) } : {}), ...(health ? { health } : {}) };
      }), () => "");
    }
    const missing = map && !o.stale && !filtering ? unmappedLines(map, rows) : [];
    if (!rows.length && !missing.length) {
      if (filtering && all.length) {
        const what = [query && `"${query}"`, o.kind, o.ready && "ready", ws && `in ${ws.label}`].filter(Boolean).join(", ");
        return console.log(`No secret matches ${what} (of ${all.length}). cast vault ls lists them all; cast vault request ${query && !/\s/.test(query) ? query : "<name>"} asks a person for one`);
      }
      return console.log(o.stale ? "Nothing needs a look: no secret is expired, expiring, never used or stale" : "The vault is empty. Store a key: cast vault add stripe-test --env STRIPE_SECRET_KEY");
    }
    const scope = await scopeNamer(deps, rows);
    console.log([...rows.map((s) => formatSecretLine(s, scope(s), now, uses.get(s.name))), ...missing].join("\n"));
  };
}

function registerListVerb(vault: Command, list: ReturnType<typeof listAction>): void {
  helpText(
    vault.command("ls").alias("list"),
    "Every secret you can use, open requests first; --stale for the ones that need a look",
    "\n\nA ready secret that needs a look carries one health word, and --stale lists only those:\n" +
      `  expired     a sign-in whose cookies ran out: save it again with cast vault save-signin\n` +
      `  expiring    a sign-in whose cookies run out within ${SECRET_HEALTH_DAYS.expiring} days\n` +
      `  never used  stored over ${SECRET_HEALTH_DAYS.unused} day ago and never read by an agent\n` +
      `  stale       last read over ${SECRET_HEALTH_DAYS.stale} days ago: still needed, or rm it\n\n` +
      "Access marks:\n" +
      "  restricted:<who>  only some people can use it; cast vault access <name> lists them\n" +
      "  exposed           people who lost use still hold its value: a person rotates it on the Vault page\n" +
      "  locked            restricted to others: if your task needs it, ask with cast vault request <name> --why \"…\"\n\n" +
      "Example: cast vault ls stripe            # name, vars, sites or note containing stripe\n" +
      "Example: cast vault ls --kind login --ready --team personal\n" +
      "Example: cast vault ls --stale --json",
  )
    .argument("[query]", "Only secrets whose name, sec-N, vars, sites or note contain this (any case)")
    .option("--kind <kind>", `Only this kind: ${SECRET_KINDS.join(", ")}`)
    .option("--ready", "Only secrets with a value (no open requests)")
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option("--stale", "Only secrets that need a look: expired, expiring, never used or stale")
    .option(...JSON_OPTION)
    .action(list);
}

/** add, rotate and fill: a value in, from a hidden prompt, stdin, a file or the environment. */
function registerWriteVerbs(vault: Command, deps: PublishDeps): void {
  valueOptions(
    helpText(
      vault.command("add"),
      "Store a secret. The value comes from a hidden prompt, stdin, --file or --from-env, never an argument",
      "\n\nA key is one line. A PEM, JSON or other multi-line value is a file: --kind file" +
        `\n\n${RUN_VARS_HELP}\nadd prints the vars it fills.\n\n` +
        "Example: cast vault add stripe-test --env STRIPE_SECRET_KEY --site dashboard.stripe.com\n" +
        totpExample("add github-bot --kind login --username ci-bot"),
    )
      .argument("<name>", "Lowercase letters, digits and hyphens, like stripe-test")
      .option("--kind <kind>", "key (default), login or file")
      .option("--env <VAR>", "Env var it fills under cast vault run (repeatable; a login: one name is the password, two are username then password)", collect, [])
      .option("--site <host>", "Site it is for (repeatable; a login needs one: it says which account it is)", collect, [])
      .option("--note <text>", "What it is for"),
  )
    .option(...ONLY_OPTION)
    .option(...WRITE_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(addAction(deps));

  const clearable = Object.keys(CLEARABLE).join(", ");
  valueOptions(
    helpText(
      vault.command("rotate"),
      "Replace a secret's value; same prompts as add",
      `. A login keeps each field left blank; --clear empties one (${clearable}).\n\n` +
        "Example: printf %s \"$NEW_KEY\" | cast vault rotate stripe-test\n" +
        "Example: cast vault rotate github-bot --clear password --username ci-bot-2\n" +
        totpExample("rotate github-bot") + "\n" +
        `Example: ${seedOnlyRotate("github-bot")}   # only the 2FA seed: a blank first line keeps the password`,
    ).argument("<name>", "Name or sec-N"),
  )
    .option("--clear <field>", `Empty a login's ${clearable} (repeatable)`, collect, [])
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: ValueOptions & WorkspacePick & { json?: boolean }) => {
      const ref = await pinRef(deps, name, o);
      const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
      if (meta.status === "requested") fail(pendingRequestLine(meta));
      const scope = await scopeOf(deps, meta);
      const payload = await payloadFor(meta.kind, o, { rotate: true, name: meta.name });
      const res = await apiPost(deps, "/cli/vault/rotate", { ref: meta.short_id, payload });
      const print = payloadFingerprint(meta.kind, payload);
      emit(o.json, { ...res, fingerprint: print }, () => `${fmt.success("rotated")} ${fmt.id(res.short_id)} ${res.name} in ${scope}${print ? `  ${fmt.muted(print)}` : ""}`);
    });

  valueOptions(
    helpText(
      vault.command("fill").alias("fulfill"),
      "Give a requested secret its value; every session that asked is told it is ready",
      "\n\nExample: cast vault fill github-bot --username ci-bot\n" + totpExample("fill github-bot --username ci-bot") + "\n" +
        `Example: printf '\\n%s\\n' "$SEED" | cast vault fill github-bot --totp   # only a 2FA seed: a blank first line leaves no password`,
    ).argument("<name>", "Name or sec-N of the request"),
  )
    .option(...JSON_OPTION)
    .action(async (ref: string, o: ValueOptions & { json?: boolean }) => {
      const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref, status: "requested" }, { read: true });
      const payload = await payloadFor(meta.kind, o);
      const res = await apiPost(deps, "/cli/vault/fulfill", { ref: meta.short_id, payload });
      emit(o.json, res, () => `${fmt.success("filled")} ${fmt.id(res.short_id)} ${res.name}${res.delivered ? fmt.muted("  the asking sessions were told") : ""}`);
    });
}

/** get, run, env and otp: values out, each read named against this session. */
function registerReadVerbs(vault: Command, deps: PublishDeps): void {
  helpText(
    vault.command("get"),
    "Print one value raw on stdout, for a pipe or a command's stdin. Never into an argument or your own output: prefer cast vault run",
    "\n\nWhat it prints, by kind (default first):\n" +
      "  key     value\n" +
      "  login   password; --field username, or --field totp for the current 2FA code (as cast vault otp prints it)\n" +
      "  file    content\n" +
      "A saved sign-in prints nothing: cast browser open loads it. A field the kind lacks is refused.\n" +
      "Never pass the value as $(cast vault get …) in an argument: other local users can read a command's arguments with ps.\n\n" +
      `${READ_EXITS}\n\nExample: gh auth login --with-token < <(cast vault get github-token)\nExample: cast vault get github-bot --field username`,
  )
    .argument("<name>", "Name or sec-N")
    .option("--field <field>", "value (key), password, username or totp (login), content (file); default: the kind's first")
    .option(...WHY_OPTION)
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .action(getAction(deps));

  helpText(
    vault.command("run"),
    "Run a command with secrets in its env; the values reach only the command, and whatever the command prints is your output",
    `\n\n${RUN_VARS_HELP}\n\n${PROJECT_MAP_HELP}\n\n` +
      "--env-file loads an env file whose values may be references: vault://<name> (a key's value, a login's password, a file's temp path) or vault://<name>/<field> (value, username, password, content). " +
      "Literal values pass through; every reference is filled from one Vault read, and an unresolved one stops the run with its fix. " +
      "A reference must be the whole value; vault:// inside a longer string is not filled. " +
      "A file that holds only references names secrets and holds no value, so it is safe to commit.\n\n" +
      "Exit codes:\n  the command's own (128+N when signal N ends it, 127 when it is not found)\n  1  also when run refuses before the command starts; the reason is on stderr\n" +
      `${ASK_FIRST_EXIT}. The command does not start.\n\n` +
      "Example: cast vault run stripe-test staging-db -- npm test\n" +
      "Example: cast vault run -- npm run dev   (the [vault] map)\n" +
      "Example: cast vault run --env-file .env.vault -- npm test   (.env.vault: STRIPE_SECRET_KEY=vault://stripe-test)",
  )
    .argument("[names...]", "Names or sec-N (none: the [vault] map), then -- and the command")
    .option("--env-file <path>", "An env file to load, vault:// values filled from the Vault (repeatable; a later file wins a var)")
    .option(...WHY_OPTION)
    .allowUnknownOption()
    .action(runAction(deps, vault));

  helpText(
    vault.command("env"),
    "Print export NAME='value' lines for eval, the vars cast vault run would set. File secrets and sign-ins are left out: use cast vault run for a file",
    "\n\nPrints values. Use it only inside eval \"$(...)\"; run on its own it puts every value in your output. Prefer cast vault run." +
      `\n\n${PROJECT_MAP_HELP}\n\n${READ_EXITS}\n\nExample: eval "$(cast vault env stripe-test)"`,
  )
    .argument("[names...]", "Names or sec-N (none: the [vault] map)")
    .option(...WHY_OPTION)
    .action(envAction(deps));

  helpText(
    vault.command("otp"),
    "Print a login's current 2FA code on stdout; the seconds it stays valid go to stderr",
    `. A code with under ${OTP_MIN_SECONDS}s left is not given: it waits for the next one.\n\n${READ_EXITS}\n\nExample: cast vault otp github-bot`,
  )
    .argument("<name>", "Name or sec-N of a login with a 2FA seed")
    .option(...WHY_OPTION)
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .action(async (name: string, o: WorkspacePick & { why?: string }) => {
      const [s] = await readSecrets(deps, [await pinRef(deps, name, o)], "otp", o.why);
      console.log(await codeFor(s!));
    });
}

/** request and save-signin: a secret this machine cannot type in. */
function registerRequestVerbs(vault: Command, deps: PublishDeps): void {
  helpText(
    vault.command("request"),
    "Ask a person for a secret you do not have. They fill it from a card in this conversation or on the Vault page, never in chat; a message arrives here when it is ready",
    ". Then end your turn dormant: the fill wakes this session. A name the Vault already holds is not asked again; it says how to use it\n\n" +
      "Example: cast vault request stripe-test --env STRIPE_SECRET_KEY --why \"run the billing tests\"\n" +
      "Example: cast vault request vercel-signin --kind signin --site vercel.com --why \"check the deploy logs\"\n" +
      "Example: cast vault request stripe-test --renew --why \"401 from Stripe: the key was rolled\"\n" +
      "Example: cast vault request prod-db --only @ana,@raj --why \"run the migration\"\n\n" +
      "A locked name (restricted to others) asks its managers for access instead. When that files a decision, it exits 3: end your turn dormant naming it.",
  )
    .argument("<name>", "The name it should have, like stripe-test")
    .option("--kind <kind>", "key (default), login, file or signin")
    .option("--env <VAR>", "Env var it should fill (repeatable)", collect, [])
    .option("--site <host>", "Site it is for (repeatable; a login needs one: it says which account it is)", collect, [])
    .option("--why <text>", "What you need it for, shown to the person")
    .option("--renew", "The one you hold stopped working: a person replaces its value in place (--why says what failed)")
    .option(...ONLY_OPTION)
    .option(...WRITE_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(requestAction(deps));

  helpText(
    vault.command("save-signin"),
    "Save a site's sign-in from your own Chrome here (--from-chrome; from an agent it posts a Yes card that saves it as the person's) or a cloud host's browser; cast browser open then starts every agent signed in",
    ". Saving again replaces it; an open request's name is filled\n\nExample: cast vault save-signin vercel.com",
  )
    .argument("<site>", "Host or URL, like vercel.com")
    .option("--name <name>", "Name it (default: <site>-signin)")
    .option("--from-chrome", "Read the sign-in out of your own Chrome on this machine; run by an agent, it posts a Yes card in the conversation instead and Yes saves it as the person's")
    .option("--check", "With --from-chrome: count the site's cookies there and store nothing")
    .addOption(new Option("--vouch <command>", "The daemon's capture command this save runs for (set by the daemon)").hideHelp())
    .addOption(new Option("--access-json <json>", "Who may use a new team sign-in, as the web chose it (set by the daemon)").hideHelp())
    .option(...WRITE_TEAM_OPTION)
    .option("--personal", "Only you can use it")
    .option(...JSON_OPTION)
    .action(async (site: string, o: any) => (await import("./signinCommand.js")).saveSigninAction(deps, writeWhere)(site, o));
}

/** show, rm, restore and ask-first: a stored secret's metadata and lifecycle, never its value. */
function registerManageVerbs(vault: Command, deps: PublishDeps): void {
  helpText(
    vault.command("show"),
    "A secret's details and recent use, by whom and from which session; never its value",
    "\n\nExample: cast vault show stripe-test",
  )
    .argument("<name>", "Name or sec-N")
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: WorkspacePick & { json?: boolean }) => {
      const ref = await pinRef(deps, name, o);
      const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
      const events: SecretEvent[] = meta.status === "locked" ? [] : await apiPost(deps, "/cli/vault/events", { ref: meta.short_id }, { read: true });
      if (o.json) return emit(true, { ...meta, events }, () => "");
      console.log(formatShow(meta, await scopeOf(deps, meta), events));
    });

  helpText(vault.command("access"), "Who can use a secret and who manages it; a locked one says how to ask",
    "\n\nRestrict a new secret with --only on add or request. A team admin restricts one still open to the team with cast vault restrict. After that, only a person changes who can use it, on the Vault page.\n\nExample: cast vault access prod-db")
    .argument("<name>", "Name or sec-N")
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: WorkspacePick & { json?: boolean }) => {
      const ref = await pinRef(deps, name, o);
      const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
      if (o.json) return emit(true, accessJson(meta), () => "");
      console.log(formatAccess(meta, await scopeOf(deps, meta)));
    });

  helpText(vault.command("restrict"), "Close a secret still open to the team to its admins and the people you name",
    ". Team admins only. Asks on a terminal; pass --yes otherwise. It never opens one: a secret already restricted is changed by a person, on the Vault page\n\nExample: cast vault restrict prod-db --manage @ana --use @raj --yes")
    .argument("<name>", "Name or sec-N")
    .option("--use <people>", "Who keeps using it: @handles or names, comma separated")
    .option("--manage <people>", "Who keeps managing it, besides the admins")
    .option("--yes", "Restrict without asking")
    .option(...READ_TEAM_OPTION)
    .option(...JSON_OPTION)
    .action(restrictAction(deps));

  helpText(vault.command("admins-only"), "Close every secret still open to the team to its admins, and new ones too",
    ". Shows what would change; --yes turns it on. Team admins only. One that is already restricted keeps its people. A person turns it off, in Settings > Vault access\n\nExample: cast vault admins-only --team Acme --yes")
    .option("--yes", "Turn it on, or resume a closing that stopped")
    .option(...WRITE_TEAM_OPTION)
    .option(...JSON_OPTION)
    .action(adminsOnlyAction(deps));

  helpText(
    vault.command("rm").alias("remove"),
    "Delete a secret. Asks on a terminal; pass --yes otherwise. Its activity stays",
    "\n\nExample: cast vault rm old-key --yes",
  )
    .argument("<name>", "Name or sec-N")
    .option("--yes", "Delete without asking")
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(rmAction(deps));

  helpText(
    vault.command("restore"),
    `Put back a value that rotate replaced in the last ${KEEP_DAYS} days. With no version, list them`,
    ": when each was replaced, by whom, its fingerprint. Restoring swaps, so the value it replaces can be put back the same way. Asks on a terminal; pass --yes otherwise\n\nExample: cast vault restore stripe-test\nExample: cast vault restore stripe-test 1 --yes",
  )
    .argument("<name>", "Name or sec-N")
    .argument("[version]", "Its number in the list (1 is the newest), or its rotated_at")
    .option("--yes", "Restore without asking")
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(restoreAction(deps));

  registerGuardVerb(vault, deps, {
    verb: "ask-first", field: "ask_first", label: "Ask first",
    what: "an agent's read waits on a person's approval, once per session",
    done: "each session's read waits on a person's approval",
  });
  registerGuardVerb(vault, deps, {
    verb: "passkey", route: "touch-id", legacy: "touch-id", field: "touch_id", label: "Passkey",
    what: "revealing the value, approving a read of it and turning a guard off take a passkey",
    done: "reveals, approvals and turning a guard off take a passkey",
  });
}

/**
 * A guard switch on a secret: Ask first or Passkey. On posts at once. Off is a
 * person's, on the Vault page, since this CLI's token is the one the gated
 * agent holds, so it never reaches the backend. `legacy` is a hidden alias for
 * a verb's old name, so scripts that spell it still work.
 */
function registerGuardVerb(vault: Command, deps: PublishDeps, g: { verb: string; route?: string; legacy?: string; field: "ask_first" | "touch_id"; label: string; what: string; done: string }): void {
  for (const name of g.legacy ? [g.verb, g.legacy] : [g.verb]) helpText(
    vault.command(name, { hidden: name !== g.verb }),
    `Turn ${g.label} on: ${g.what}. Only a person turns it off, on the Vault page`,
    `, since this CLI's token is the one the gated agent holds\n\nExample: cast vault ${g.verb} stripe-live on`,
  )
    .argument("<name>", "Name or sec-N")
    .argument("<on>", "on (off is refused here: a person turns it off on the Vault page)")
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, state: string, o: WorkspacePick & { json?: boolean }) => {
      if (state === "off") fail(`Only a person turns ${g.label} off: switch it off in ${name}'s panel on the Vault page`);
      if (state !== "on") fail(`${g.label} takes on: cast vault ${g.verb} ${name} on`);
      const ref = await pinRef(deps, name, o);
      const res = await apiPost(deps, `/cli/vault/${g.route ?? g.verb}`, { ref, [g.field]: true });
      emit(o.json, res, () => `${fmt.success(`${g.label.toLowerCase()} on`)} ${fmt.id(res.short_id)} ${res.name}${fmt.muted(`  ${g.done}`)}`);
    });
}

function addAction(deps: PublishDeps) {
  return async (name: string, o: ValueOptions & { kind?: string; env: string[]; site: string[]; note?: string; only?: string; team?: string; personal?: boolean; json?: boolean }) => {
    const kind = kindOf(o.kind, ["key", "login", "file"]);
    const problem = secretNameProblem(name) ?? secretEnvProblem({ name, kind, env: o.env });
    if (problem) fail(problem);
    const where = await writeWhere(deps, o.personal ? "personal" : o.team);
    const only = o.only === undefined ? null : await onlyFor(deps, o.only, where);
    const payload = await payloadFor(kind, o);
    const res = await apiPost(deps, "/cli/vault/create", {
      name,
      kind,
      payload,
      ...(o.env.length ? { env: o.env } : {}),
      ...(o.site.length ? { sites: o.site } : {}),
      ...(o.note ? { note: o.note } : {}),
      ...(only ? { access: only.access } : {}),
      ...where.body,
    });
    const print = payloadFingerprint(kind, payload);
    const vars = envFor({ name: res.name, kind, env: o.env }).map((b) => b.var);
    const restricted = only ? `  ${fmt.accent(`only ${only.names.join(", ")}`)}` : "";
    emit(o.json, { ...res, saved_in: where.label, fingerprint: print, env_vars: vars }, () => `${fmt.success("stored")} ${fmt.id(res.short_id)} ${res.name} in ${where.label}${restricted}  ${fmt.muted(`run fills ${vars.join(", ")}`)}${print ? `  ${fmt.muted(print)}` : ""}`);
  };
}

function getAction(deps: PublishDeps) {
  return async (name: string, o: WorkspacePick & { field?: string; why?: string }) => {
    const field = o.field as GetField | undefined;
    if (field && !GET_FIELDS.includes(field)) fail(`--field takes ${GET_FIELDS.join(", ")}`);
    const ref = await pinRef(deps, name, o);
    const [s] = await readSecrets(deps, [ref], field === "totp" ? "otp" : "get", o.why);
    const refusal = field && getFieldRefusal(s!, field);
    if (refusal) fail(refusal);
    const want = field ?? defaultField(s!.kind);
    let value: string;
    if (want === "totp") value = await codeFor(s!);
    else {
      const got = want ? fieldValue(s!, want) : fieldValue(s!, "value");
      if ("error" in got) fail(got.error);
      value = got.value;
    }
    process.stdout.write(process.stdout.isTTY && !value.endsWith("\n") ? `${value}\n` : value);
  };
}

function runAction(deps: PublishDeps, vault: Command) {
  return async () => {
    const split = splitRunArgs(rawArgsOf(vault));
    if (!split || !split.command.length) fail("Put the command after --: cast vault run stripe-test -- npm test");
    if (split.envFiles.includes("")) fail("--env-file takes a path: cast vault run --env-file .env -- npm test");
    const stray = split.names.find((n) => n.startsWith("-"));
    if (stray) fail(`${stray} is not a cast vault run option (it takes --env-file and --why before --). To fill a var name of your own: cast vault run --env-file <(echo STRIPE_KEY=vault://stripe-test) -- npm test`);
    const files = readEnvFiles(split.envFiles.map((p) => path.resolve(cwd(), p)));
    if (files.problems.length) fail(files.problems.join("\n"));
    for (const w of files.warnings) console.error(fmt.warning(w));
    const referenced = referencedSecrets(files.entries);
    const listMetas = metasOnce(deps);
    if (referenced.length) {
      const gaps = unresolvedRefs(files.entries, await listMetas(), await preferredWorkspace(deps));
      if (gaps.length) fail(`Unresolved vault:// references, so nothing ran:\n${gaps.join("\n")}`);
    }
    const { refs, project } = await refsFor(deps, {
      names: split.names,
      example: "cast vault run stripe-test -- npm test",
      referenced: split.envFiles.length ? referenced : undefined,
      files: true,
      listMetas,
    });
    const secrets = refs.length ? await readSecrets(deps, refs, "run", split.why) : [];
    // An empty map keeps a secret named only in an env file from adding its own env names.
    const m = materialized(secrets, { map: project ? envToSecret(project) : {}, named: split.names });
    const fromFiles = envFromFiles(files.entries, secrets, m.paths);
    if (fromFiles.problems.length) {
      m.cleanup();
      fail(`Unresolved vault:// references, so nothing ran:\n${fromFiles.problems.join("\n")}`);
    }
    reportGaps(unfilledGaps(project ?? {}, m.unfilled), m.cleanup);
    if (m.skipped.length) console.error(fmt.muted(`${m.skipped.join(", ")}: a saved sign-in has no env var; cast browser open uses it`));
    process.exit(await runWith(split.command, { ...m.env, ...fromFiles.env }, m.cleanup));
  };
}

function envAction(deps: PublishDeps) {
  return async (names: string[], o: { why?: string }) => {
    const { refs, project } = await refsFor(deps, { names, example: "eval \"$(cast vault env stripe-test)\"", files: false, listMetas: metasOnce(deps) });
    const m = materialized(refs.length ? await readSecrets(deps, refs, "env", o.why) : [], { map: project && envToSecret(project), named: names, writeFiles: false });
    reportGaps(unfilledGaps(project ?? {}, m.unfilled));
    if (m.skipped.length) console.error(fmt.muted(`left out ${m.skipped.join(", ")}: use cast vault run for files and sign-ins`));
    const out = exportLines(m.env);
    if (out) console.log(out);
  };
}

function requestAction(deps: PublishDeps) {
  return async (name: string, o: { kind?: string; env: string[]; site: string[]; why?: string; renew?: boolean; only?: string; team?: string; personal?: boolean; json?: boolean }, cmd: Command) => {
    const verbs = new Set(cmd.parent?.commands.flatMap((c) => [c.name(), ...c.aliases()]));
    if (verbs.has(name)) fail(`"${name}" is a vault verb, not a secret name: cast vault ${name} --help says what it does (cast vault show sec-N shows a request)`);
    // Sent only when given: an open request keeps the kind its first asker named.
    const kind = o.kind ? kindOf(o.kind, SECRET_KINDS) : undefined;
    const envProblem = kind && secretEnvProblem({ name, kind, env: o.env });
    if (envProblem) fail(envProblem);
    if (o.renew) refuseNewSecretFlags(name, o);
    // Every workspace you can read, not only the one the request would land in: a name that already works anywhere needs no ask.
    const before: SecretMeta[] = await apiPost(deps, "/cli/vault/list", {}, { read: true });
    const ready = before.filter((r) => (r.name === name || r.short_id === name) && r.status === "ready");
    const convo = conversationOf(deps);
    if (o.renew) return renewRequest(deps, name, o, ready, convo, scopeNamer);
    if (ready.length) {
      const scope = await scopeNamer(deps, ready);
      const use = ready[0]!.kind === "signin" ? "cast browser open loads it" : `cast vault run ${name} -- <cmd>`;
      const message = `${name} already exists in ${ready.map((r) => `${scope(r)} (${r.short_id})`).join(" and ")}: ${use}. If it stopped working, ask for a new value: cast vault request ${name} --renew --why "<what failed>"`;
      return emit(o.json, { exists: true, short_id: ready[0]!.short_id, name, message }, () => message);
    }
    const where = await writeWhere(deps, o.personal ? "personal" : o.team);
    const only = o.only === undefined ? null : await onlyFor(deps, o.only, where);
    const res = await apiPost(deps, "/cli/vault/request", {
      name,
      ...(kind ? { kind } : {}),
      ...(o.why ? { why: o.why } : {}),
      ...(o.env.length ? { env: o.env } : {}),
      ...(o.site.length ? { sites: o.site } : {}),
      ...(only ? { access: only.access } : {}),
      ...convo,
      ...where.body,
    });
    // A name the caller cannot use: the server asked its managers instead. A filed decision is waited on like Ask first.
    if (res.access_ask) return void (emit(o.json, res, () => res.message), res.decision && process.exit(NEEDS_APPROVAL_EXIT));
    const again = before.some((r) => r.short_id === res.short_id);
    emit(o.json, again ? { ...res, asked_again: true } : res, () => {
      if (res.exists) return res.message;
      const lines = [again
        ? `${fmt.warning("already requested")} (${fmt.id(res.short_id)}) ${res.name} in ${where.label}, asked again`
        : `${fmt.warning("requested")} ${fmt.id(res.short_id)} ${res.name} in ${where.label}`];
      if (!convo.conversation) lines.push("No session detected, so no conversation will be told: a person fills it on the Vault page");
      else lines.push(
        "A person fills it from the card in this conversation or on the Vault page; a message arrives here when it is ready.",
        `End your turn dormant naming it: cast state --status dormant "Waiting on ${res.short_id} (${res.name}) from the Vault"`,
      );
      return lines.join("\n");
    });
  };
}

function restrictAction(deps: PublishDeps) {
  return async (name: string, o: WorkspacePick & { use?: string; manage?: string; yes?: boolean; json?: boolean }) => {
    const ref = await pinRef(deps, name, o);
    const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
    const scope = await scopeOf(deps, meta);
    if (!meta.workspace.startsWith("team:")) fail(`${meta.name} is personal: it is yours alone`);
    const res = restrictedAccess(o, await teamPeople(deps, meta.workspace.slice("team:".length)), scope);
    if ("error" in res) fail(res.error);
    const what = `${meta.short_id} ${meta.name} in ${scope} to ${res.who}`;
    if (!(await confirmed(o, `Restrict ${what}?`, `This restricts ${what}, and everyone else loses it. Re-run with --yes`))) return console.log("Kept");
    const done = await apiPost(deps, "/cli/vault/restrict", { ref: meta.short_id, access: res.access });
    emit(o.json, done, () => `${fmt.success("restricted")} ${fmt.id(done.short_id)} ${done.name} to ${res.who}`);
  };
}

function adminsOnlyAction(deps: PublishDeps) {
  return async (o: { team?: string; yes?: boolean; json?: boolean }) => {
    const where = await writeWhere(deps, o.team);
    if (!("team_id" in where.body)) fail("Admins only is a team's: name one with --team");
    const { team_id } = where.body;
    const look = async (): Promise<AdminsOnlyPreview> =>
      (await apiPost(deps, "/cli/vault/admins-only-preview", { team_id }, { read: true })) ?? fail(`Only ${where.label}'s admins see or change this`);
    const before = await look();
    if (!o.yes || (before.on && !before.closing?.stopped)) {
      return emit(o.json, before, () => formatAdminsOnly(before, where.label) + (before.on ? "" : "\nTurn it on by running this again with --yes"));
    }
    await apiPost(deps, "/cli/vault/admins-only", { team_id, on: true });
    const after = await look();
    emit(o.json, after, () => formatAdminsOnly(after, where.label));
  };
}

function rmAction(deps: PublishDeps) {
  return async (name: string, o: WorkspacePick & { yes?: boolean; json?: boolean }) => {
    const ref = await pinRef(deps, name, o);
    const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
    const scope = await scopeOf(deps, meta);
    const what = `${meta.short_id} ${meta.name} in ${scope}`;
    if (!(await confirmed(o, `Delete ${what} for everyone who uses it?`, `Deleting ${what} cannot be undone. Re-run with --yes: cast vault rm ${meta.short_id} --yes`))) return console.log("Kept");
    const res = await apiPost(deps, "/cli/vault/rm", { ref: meta.short_id });
    emit(o.json, res, () => `${fmt.success("deleted")} ${fmt.id(res.short_id)} ${res.name} in ${scope}`);
  };
}

function restoreAction(deps: PublishDeps) {
  return async (name: string, version: string | undefined, o: WorkspacePick & { yes?: boolean; json?: boolean }) => {
    const ref = await pinRef(deps, name, o);
    const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
    const versions: SecretVersionMeta[] = await apiPost(deps, "/cli/vault/versions", { ref: meta.short_id }, { read: true });
    if (version === undefined) {
      if (o.json) return emit(true, versions, () => "");
      return console.log(versions.length ? formatVersions(meta.name, versions) : `${meta.name} has no earlier value: rotate keeps the one it replaces for ${KEEP_DAYS} days`);
    }
    const ver = pickVersion(versions, version);
    if (!ver) fail(`${meta.name} has no version ${version}: cast vault restore ${meta.name} lists them`);
    const what = `the value replaced ${ago(ver.rotated_at)}${ver.fingerprint ? ` (${ver.fingerprint})` : ""}`;
    if (!(await confirmed(o, `Put back ${what} as ${meta.name} for everyone who uses it?`, `Restoring changes ${meta.name} for everyone who uses it. Re-run with --yes: cast vault restore ${meta.name} ${version} --yes`))) return console.log("Kept");
    const scope = await scopeOf(deps, meta);
    const res = await apiPost(deps, "/cli/vault/restore", { ref: meta.short_id, version: ver._id });
    emit(o.json, res, () => `${fmt.success("restored")} ${fmt.id(res.short_id)} ${res.name} in ${scope}  ${fmt.muted(`${what}; the value it replaced is now version 1`)}`);
  };
}

/** A login's current 2FA code (freshTotp), with the seconds it stays valid on stderr, where an agent reading the code sees them too. */
async function codeFor(s: ReadSecret): Promise<string> {
  if (s.kind !== "login") fail(`${s.name} is a ${s.kind}, not a login: otp needs a login with a 2FA seed`);
  const seed = (s.payload as LoginPayload).totp_seed;
  if (!seed) fail(`${s.name} has no 2FA seed: add one, keeping the password, with ${seedOnlyRotate(s.name)}`);
  try {
    const { code, remaining } = await freshTotp(seed);
    console.error(fmt.muted(`${remaining}s left`));
    return code;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
