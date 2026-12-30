// The line profile (docs/architecture/line-profile.md LP2): what a repo says
// about its own line in `.codecast/line.toml`, validated and merged with the
// defaults a repo without one gets. One loader, read by `cast line profile`,
// by `cast signal add` and `cast goals` for their defaults (team, project),
// and by the runner for the values the shipped template names.
//
// Unknown keys are refused with the path of the key, so a typo never turns
// into a default that silently stands.
import fs from "node:fs";
import path from "node:path";
import { SIGNAL_KINDS, type SignalKind } from "@codecast/shared/contracts/signalFingerprint";
import { LINE_DEPLOY_KEYS, LINE_DEPLOY_STEPS, LINE_DEPLOY_TRIGGERS, normalizeDeployTarget, normalizeRoleHandle, type LineDeployTrigger } from "@codecast/shared/contracts/lineDeploy";
import {
  CAPS_KEYS,
  CODECAST_PRINCIPLES,
  CODECAST_PROMPTING,
  COMMAND_KEYS,
  LINE_FINDER_GROUPS,
  LINE_PROFILE_DEFAULTS,
  LINE_PROFILE_REL_PATH,
  MERGE_KEYS,
  MERGE_METHODS,
  isLineCount,
  lineProfileNotes,
  splitFinderKind,
  type LineFinder,
  type LineFinderGroup,
  type LineProfile,
  type LineValueSource,
} from "@codecast/shared/contracts/lineProfile";

export { LINE_PROFILE_REL_PATH, CODECAST_PROMPTING, CODECAST_PRINCIPLES, LINE_PROFILE_DEFAULTS, COMMAND_KEYS, CAPS_KEYS };

/** The principles a line reads, as prose for a node prompt: the shared set, then the profile's own files. */
export function principlesProse(paths: string[]): string {
  const shared = `${CODECAST_PRINCIPLES} (the shared set)`;
  return paths.length ? `${shared} and ${paths.join(", ")} (this project's own)` : shared;
}

export type { LineFinder, LineProfile };

export type ValueSource = LineValueSource;

export interface ResolvedLineProfile {
  /** The directory holding `.codecast/line.toml`, else the repository root, else null. */
  root: string | null;
  /** The profile file read, or null when the repo has none. */
  file: string | null;
  profile: LineProfile;
  /** Where each value came from, by dotted key (team, commands.check, caps.cards, finders, ...). */
  sources: Record<string, ValueSource>;
  /** What a default means for the line, one line each (a station that passes with a note). */
  notes: string[];
  /** Shapes the loader accepted but the contract spells another way; the file should change. */
  warnings: string[];
  /**
   * `[line] ci_paths`: paths beyond `.github/**` and `.codecast/**` that decide what CI runs (scripts CI calls to
   * scope itself). A change touching one goes to a person, since CI cannot vouch for a change to itself. `cast flow
   * ci` reads the base's copy, never the change's; kept off `profile` so a publish carries nothing an older backend
   * refuses.
   */
  ci_paths?: string[];
}

export class LineProfileError extends Error {
  constructor(message: string, file?: string) {
    super(file ? `${file}: ${message}` : message);
    this.name = "LineProfileError";
  }
}

/** The values a profile file sets; anything absent takes the default. */
export type LineProfileValues = Omit<{ [K in keyof LineProfile]?: LineProfile[K] }, "commands" | "caps" | "merge" | "deploy"> & {
  commands?: { [K in keyof LineProfile["commands"]]?: string };
  caps?: { cards?: number; stations?: Record<string, number> };
  merge?: Partial<NonNullable<LineProfile["merge"]>>;
  deploy?: Partial<NonNullable<LineProfile["deploy"]>>;
  ci_paths?: string[];
};

export const LINE_KEYS = ["team", "project", "principles", "prompting", "size_budget", "watch_days", "commands", "caps", "merge", "deploy", "finders", "ci_paths"] as const;
export const FINDER_KEYS = ["id", "source", "kind", "fingerprint", "runs", "opens_causes", "project", "label", "what", "group"] as const;

const isTable = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x) && !(x instanceof Date);

/**
 * A key this cast does not know is ignored with a warning, never refused: the
 * profile travels with the checkout, so a branch can carry keys a newer cast
 * added while an older cast (another device, a stale tree) reads it. Refusing
 * would stop every line run on that machine until it upgrades.
 */
function warnUnknown(table: Record<string, unknown>, known: readonly string[], where: string, warnings: string[], unknownKeys: string[]): void {
  const bad = Object.keys(table).filter((k) => !known.includes(k));
  unknownKeys.push(...bad.map((k) => `${where} "${k}"`));
  if (bad.length) warnings.push(`${where} has unknown key${bad.length > 1 ? "s" : ""} ${bad.map((k) => `"${k}"`).join(", ")}, ignored: a typo, or a key from a newer cast (known: ${known.join(", ")})`);
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) throw new LineProfileError(`${where} must be a non-empty string`);
  return value.trim();
}

function count(value: unknown, where: string): number {
  if (!isLineCount(value)) throw new LineProfileError(`${where} must be a positive integer`);
  return value;
}

/**
 * A finder's kind: one kind, a list of kinds, or "any". A sentence such as
 * "prompt_miss, bug or request" is read as the list it names, with a warning,
 * because the contract's form is the list.
 */
export function parseFinderKind(value: unknown, where: string, warnings: string[]): LineFinder["kind"] {
  const check = (k: string): SignalKind => {
    const kind = k.trim().toLowerCase();
    if (!(SIGNAL_KINDS as readonly string[]).includes(kind)) throw new LineProfileError(`${where} names unknown kind "${k.trim()}" (kinds: ${SIGNAL_KINDS.join(", ")}, or "any")`);
    return kind as SignalKind;
  };
  if (Array.isArray(value)) {
    if (!value.length) throw new LineProfileError(`${where} must name at least one kind`);
    return [...new Set(value.map((k, i) => check(text(k, `${where}[${i}]`))))];
  }
  const raw = text(value, where);
  const parts = splitFinderKind(raw);
  if (parts === "any") return "any";
  const kinds = [...new Set(parts.map(check))];
  if (parts.length > 1) warnings.push(`${where} = "${raw}" is a sentence; write the list: kind = [${kinds.map((k) => `"${k}"`).join(", ")}]`);
  return kinds;
}

/** Parse and validate `.codecast/line.toml` text: the values it sets, and the warnings. */
/** `unknownKeys` names each ignored key by where it sits (`[line] "extra"`), so a writer can refuse the ones it adds. */
export function parseLineProfileText(textIn: string, file?: string): { values: LineProfileValues; warnings: string[]; unknownKeys: string[] } {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(textIn);
  } catch (err) {
    throw new LineProfileError(`invalid TOML: ${err instanceof Error ? err.message : String(err)}`, file);
  }
  const warnings: string[] = [];
  const unknownKeys: string[] = [];
  try {
    if (!isTable(raw)) throw new LineProfileError("must be a TOML table");
    warnUnknown(raw, ["line"], "the file", warnings, unknownKeys);
    if (raw.line === undefined) return { values: {}, warnings, unknownKeys };
    if (!isTable(raw.line)) throw new LineProfileError("[line] must be a table");
    const line = raw.line;
    warnUnknown(line, LINE_KEYS, "[line]", warnings, unknownKeys);
    const values: LineProfileValues = {};
    if (line.team !== undefined) values.team = text(line.team, "[line] team");
    if (line.project !== undefined) values.project = text(line.project, "[line] project");
    if (line.principles !== undefined) {
      values.principles = typeof line.principles === "string"
        ? [text(line.principles, "[line] principles")]
        : Array.isArray(line.principles)
          ? line.principles.map((p, i) => text(p, `[line] principles[${i}]`))
          : (() => { throw new LineProfileError("[line] principles must be a path or a list of paths"); })();
    }
    if (line.prompting !== undefined) values.prompting = text(line.prompting, "[line] prompting");
    if (line.size_budget !== undefined) values.size_budget = count(line.size_budget, "[line] size_budget");
    if (line.watch_days !== undefined) values.watch_days = count(line.watch_days, "[line] watch_days");
    if (line.commands !== undefined) {
      if (!isTable(line.commands)) throw new LineProfileError("[line.commands] must be a table");
      warnUnknown(line.commands, COMMAND_KEYS, "[line.commands]", warnings, unknownKeys);
      values.commands = {};
      for (const k of COMMAND_KEYS) if (line.commands[k] !== undefined) values.commands[k] = text(line.commands[k], `[line.commands] ${k}`);
    }
    if (line.caps !== undefined) {
      if (!isTable(line.caps)) throw new LineProfileError("[line.caps] must be a table");
      warnUnknown(line.caps, [...CAPS_KEYS, "stations"], "[line.caps]", warnings, unknownKeys);
      values.caps = {};
      if (line.caps.cards !== undefined) values.caps.cards = count(line.caps.cards, "[line.caps] cards");
      if (line.caps.stations !== undefined) {
        if (!isTable(line.caps.stations)) throw new LineProfileError("[line.caps.stations] must be a table: a station id = the most runs it takes at once");
        values.caps.stations = {};
        for (const [id, n] of Object.entries(line.caps.stations)) {
          if (!/^[a-z][a-z0-9_]*$/.test(id)) throw new LineProfileError(`[line.caps.stations] "${id}" is not a station id`);
          values.caps.stations[id] = count(n, `[line.caps.stations] ${id}`);
        }
      }
    }
    if (line.merge !== undefined) {
      if (!isTable(line.merge)) throw new LineProfileError("[line.merge] must be a table");
      warnUnknown(line.merge, MERGE_KEYS, "[line.merge]", warnings, unknownKeys);
      values.merge = {};
      if (line.merge.auto !== undefined) {
        if (typeof line.merge.auto !== "boolean") throw new LineProfileError("[line.merge] auto must be true or false");
        values.merge.auto = line.merge.auto;
      }
      if (line.merge.method !== undefined) {
        const method = text(line.merge.method, "[line.merge] method");
        if (!(MERGE_METHODS as readonly string[]).includes(method)) throw new LineProfileError(`[line.merge] method must be one of ${MERGE_METHODS.join(", ")}`);
        values.merge.method = method as (typeof MERGE_METHODS)[number];
      }
    }
    if (line.deploy !== undefined) {
      if (!isTable(line.deploy)) throw new LineProfileError("[line.deploy] must be a table");
      warnUnknown(line.deploy, LINE_DEPLOY_KEYS, "[line.deploy]", warnings, unknownKeys);
      values.deploy = {};
      if (line.deploy.command !== undefined) values.deploy.command = text(line.deploy.command, "[line.deploy] command");
      if (line.deploy.target !== undefined) values.deploy.target = normalizeDeployTarget(text(line.deploy.target, "[line.deploy] target"));
      if (line.deploy.trigger !== undefined) {
        const trigger = text(line.deploy.trigger, "[line.deploy] trigger");
        if (!(LINE_DEPLOY_TRIGGERS as readonly string[]).includes(trigger)) throw new LineProfileError(`[line.deploy] trigger must be one of ${LINE_DEPLOY_TRIGGERS.join(", ")}`);
        values.deploy.trigger = trigger as LineDeployTrigger;
      }
      if (line.deploy.role !== undefined) values.deploy.role = normalizeRoleHandle(text(line.deploy.role, "[line.deploy] role"));
      for (const step of LINE_DEPLOY_STEPS) {
        if (step !== "send" && line.deploy[step] !== undefined) values.deploy[step] = text(line.deploy[step], `[line.deploy] ${step}`);
      }
      if (values.deploy.trigger === "role" && !values.deploy.role) throw new LineProfileError('[line.deploy] trigger = "role" needs role: the handle of the role that deploys');
      if (values.deploy.trigger === "schedule" || values.deploy.trigger === "count") warnings.push(`[line.deploy] trigger = "${values.deploy.trigger}" is not built yet: only a person starts this line's deploys`);
    }
    if (line.ci_paths !== undefined) {
      if (!Array.isArray(line.ci_paths)) throw new LineProfileError("[line] ci_paths must be a list of path patterns");
      values.ci_paths = line.ci_paths.map((p, i) => text(p, `[line] ci_paths[${i}]`));
    }
    if (line.finders !== undefined) {
      if (!Array.isArray(line.finders)) throw new LineProfileError("[[line.finders]] must be an array of tables");
      const seen = new Set<string>();
      values.finders = line.finders.map((f, i) => {
        const where = `[[line.finders]] #${i + 1}`;
        if (!isTable(f)) throw new LineProfileError(`${where} must be a table`);
        warnUnknown(f, FINDER_KEYS, where, warnings, unknownKeys);
        const id = text(f.id, `${where} id`);
        if (seen.has(id)) throw new LineProfileError(`${where} repeats id "${id}"`);
        seen.add(id);
        const at = `[[line.finders]] "${id}"`;
        const finder: LineFinder = {
          id,
          source: text(f.source, `${at} source`),
          kind: parseFinderKind(f.kind, `${at} kind`, warnings),
          fingerprint: text(f.fingerprint, `${at} fingerprint`),
        };
        if (f.runs !== undefined) finder.runs = text(f.runs, `${at} runs`);
        if (f.opens_causes !== undefined) {
          if (typeof f.opens_causes !== "boolean") throw new LineProfileError(`${at} opens_causes must be true or false`);
          if (f.opens_causes) finder.opens_causes = true;
        }
        if (f.project !== undefined) finder.project = text(f.project, `${at} project`);
        if (f.label !== undefined) finder.label = text(f.label, `${at} label`);
        if (f.what !== undefined) finder.what = text(f.what, `${at} what`);
        if (f.group !== undefined) {
          const group = text(f.group, `${at} group`);
          if (!(LINE_FINDER_GROUPS as readonly string[]).includes(group)) throw new LineProfileError(`${at} group must be one of ${LINE_FINDER_GROUPS.join(", ")}`);
          finder.group = group as LineFinderGroup;
        }
        return finder;
      });
    }
    return { values, warnings, unknownKeys };
  } catch (err) {
    if (err instanceof LineProfileError && file) throw new LineProfileError(err.message, file);
    throw err;
  }
}

/** The defaults with the file's values laid over them, and where each came from. */
export function resolveLineProfile(values: LineProfileValues, opts: { root?: string | null; file?: string | null; warnings?: string[] } = {}): ResolvedLineProfile {
  const d = LINE_PROFILE_DEFAULTS;
  const sources: Record<string, ValueSource> = {};
  const pick = <T>(key: string, value: T | undefined, fallback: T): T => {
    sources[key] = value === undefined ? "default" : "file";
    return value === undefined ? fallback : value;
  };
  const profile: LineProfile = {
    team: pick("team", values.team, d.team),
    project: pick("project", values.project, d.project),
    principles: pick("principles", values.principles, d.principles),
    prompting: pick("prompting", values.prompting, d.prompting),
    size_budget: pick("size_budget", values.size_budget, d.size_budget),
    watch_days: pick("watch_days", values.watch_days, d.watch_days),
    commands: {
      check: pick("commands.check", values.commands?.check, d.commands.check),
      prove: pick("commands.prove", values.commands?.prove, d.commands.prove),
      eval: pick("commands.eval", values.commands?.eval, d.commands.eval),
      ship: pick("commands.ship", values.commands?.ship, d.commands.ship),
      preview: pick("commands.preview", values.commands?.preview, d.commands.preview ?? null),
      preview_down: pick("commands.preview_down", values.commands?.preview_down, d.commands.preview_down ?? null),
    },
    caps: {
      cards: pick("caps.cards", values.caps?.cards, d.caps.cards),
      // One source per station, keyed as its row prints (caps.stations.<id>).
      ...(values.caps?.stations ? { stations: Object.fromEntries(Object.entries(values.caps.stations).map(([id, n]) => [id, pick(`caps.stations.${id}`, n, n)])) } : {}),
    },
    merge: {
      auto: pick("merge.auto", values.merge?.auto, d.merge!.auto),
      method: pick("merge.method", values.merge?.method, d.merge!.method),
    },
    deploy: {
      command: pick("deploy.command", values.deploy?.command, d.deploy!.command),
      target: pick("deploy.target", values.deploy?.target, d.deploy!.target),
      trigger: pick("deploy.trigger", values.deploy?.trigger, d.deploy!.trigger),
      // The role and the steps ride only when set, so a profile that names none
      // publishes the shape an older backend accepts.
      ...optionalDeployFields(values.deploy, sources),
    },
    finders: pick("finders", values.finders, d.finders),
  };
  const notes = lineProfileNotes(profile);
  return { root: opts.root ?? null, file: opts.file ?? null, profile, sources, notes, warnings: opts.warnings ?? [], ...(values.ci_paths ? { ci_paths: values.ci_paths } : {}) };
}

/** `[line.deploy]` role and step commands the file sets (deploys.md DP4, DP8), each with its source. */
function optionalDeployFields(deploy: LineProfileValues["deploy"], sources: Record<string, ValueSource>): Partial<NonNullable<LineProfile["deploy"]>> {
  const out: Partial<NonNullable<LineProfile["deploy"]>> = {};
  for (const k of ["role", ...LINE_DEPLOY_STEPS.filter((s) => s !== "send")] as const) {
    const value = deploy?.[k];
    if (value) { out[k] = value; sources[`deploy.${k}`] = "file"; }
  }
  return out;
}

/** The nearest `.codecast/line.toml` from `cwd` up, stopping at the repository root (the first directory holding `.git`). */
/** A repository's root: its `.git` is a worktree's pointer file or a git dir
 *  holding HEAD. A bare `.git` directory without one (a tool's leftover hooks,
 *  say) is no repository, and the search goes on past it. */
function isRepoRoot(dir: string): boolean {
  const git = path.join(dir, ".git");
  try {
    return fs.statSync(git).isFile() || fs.existsSync(path.join(git, "HEAD"));
  } catch {
    return false;
  }
}

export function findLineProfile(cwd: string): { file: string | null; root: string | null } {
  let dir = path.resolve(cwd);
  for (;;) {
    const file = path.join(dir, LINE_PROFILE_REL_PATH);
    if (fs.existsSync(file)) return { file, root: dir };
    if (isRepoRoot(dir)) return { file: null, root: dir };
    const up = path.dirname(dir);
    if (up === dir) return { file: null, root: null };
    dir = up;
  }
}

/** The resolved profile for a directory. Throws LineProfileError on a malformed file. */
export function loadLineProfile(cwd: string = process.env.CODECAST_CWD || process.cwd()): ResolvedLineProfile {
  const { file, root } = findLineProfile(cwd);
  if (!file) return resolveLineProfile({}, { root });
  const { values, warnings } = parseLineProfileText(fs.readFileSync(file, "utf8"), file);
  return resolveLineProfile(values, { root, file, warnings });
}


/**
 * The run values a profile command may name (LP2 "$vars expand"). The runner
 * hands them to every station script as environment variables, so a command
 * such as `line.ts prove --dir $run_dir` expands them in its own shell.
 */
export const LINE_COMMAND_VARS = ["task_id", "change_id", "run_ref", "branch", "default_branch", "run_dir", "run_id", "project_path", "worktree"] as const;

/** The environment a station script runs a profile command in: LINE_COMMAND_VARS from the run's context, the ones it has. */
export function lineCommandEnv(context: Record<string, string>): Record<string, string> {
  return Object.fromEntries(LINE_COMMAND_VARS.filter((k) => context[k] !== undefined).map((k) => [k, context[k]]));
}

/**
 * The profile as flat `line.<key>` variables (the runner's `$line.commands.check`).
 * Commands absent from the profile are empty, so an edge condition can test
 * them; principles read as prose in a node prompt (the shared set, then the profile's files).
 */
export function lineProfileVars(profile: LineProfile): Record<string, string> {
  const vars: Record<string, string> = {
    "line.team": profile.team ?? "",
    "line.project": profile.project ?? "",
    "line.principles": principlesProse(profile.principles),
    "line.prompting": profile.prompting,
    "line.size_budget": String(profile.size_budget),
    "line.watch_days": String(profile.watch_days),
    "line.caps.cards": String(profile.caps.cards),
  };
  for (const [id, n] of Object.entries(profile.caps.stations ?? {})) vars[`line.caps.stations.${id}`] = String(n);
  for (const k of COMMAND_KEYS) vars[`line.commands.${k}`] = profile.commands[k] ?? "";
  return vars;
}

/** `cast line profile`: every value with where it came from. */
export function formatLineProfile(r: ResolvedLineProfile): string {
  const p = r.profile;
  const rows: Array<[string, string]> = [
    ["team", p.team ?? "(none: the session's team, else the directory's mapping)"],
    ["project", p.project ?? "(none)"],
    ["principles", `${p.principles.length ? p.principles.join(", ") : "(none)"}, read with the shared set`],
    ["prompting", p.prompting],
    ["size_budget", String(p.size_budget)],
    ["watch_days", String(p.watch_days)],
    ...COMMAND_KEYS.map((k): [string, string] => [`commands.${k}`, p.commands[k] ?? "(none)"]),
    ["caps.cards", String(p.caps.cards)],
    ...Object.entries(p.caps.stations ?? {}).map(([id, n]): [string, string] => [`caps.stations.${id}`, `${n} at once`]),
    ["merge.auto", String(p.merge?.auto ?? false)],
    ["merge.method", p.merge?.method ?? "squash"],
    ["deploy.command", p.deploy?.command ?? "(none: the line stops at Ship)"],
    ["deploy.target", p.deploy?.target ?? "(none)"],
    ["deploy.trigger", p.deploy?.trigger ?? "person"],
    ...(p.deploy?.role ? [["deploy.role", `@${p.deploy.role}`] as [string, string]] : []),
    ...LINE_DEPLOY_STEPS.filter((s) => s !== "send" && p.deploy?.[s]).map((s): [string, string] => [`deploy.${s}`, p.deploy![s as "ci"]!]),
  ];
  const width = Math.max(...rows.map(([k]) => k.length));
  const out = [r.file ? `profile ${r.file}` : `no ${LINE_PROFILE_REL_PATH}${r.root ? ` in ${r.root}` : ""}: every value is a default`, ""];
  for (const [k, v] of rows) out.push(`${k.padEnd(width)}  ${v}  (${r.sources[k]})`);
  out.push("", `finders (${p.finders.length}, ${r.sources.finders})`);
  for (const f of p.finders) {
    const kinds = f.kind === "any" ? "any" : f.kind.join(", ");
    out.push(`  ${f.id}${f.label ? ` "${f.label}"` : ""}${f.group ? ` [${f.group}]` : ""}  ${f.source}  ${kinds}  ${f.fingerprint}  -> ${f.project ?? p.project ?? "(no project)"}${f.opens_causes ? "  opens problems" : ""}${f.what ? `\n    what: ${f.what}` : ""}${f.runs ? `\n    runs: ${f.runs}` : ""}`);
  }
  if (r.notes.length) out.push("", ...r.notes.map((n) => `note: ${n}`));
  if (r.warnings.length) out.push("", ...r.warnings.map((w) => `warning: ${w}`));
  return `${out.join("\n")}\n`;
}

/**
 * A starter `.codecast/line.toml` for a repo that has none (LP7): the defaults
 * written out so a person sees what is in force, with the project (and team,
 * when known) filled in. Optional commands and a finder stay as comments with
 * their contract, so the file parses to exactly the defaults plus those two.
 */
export function starterLineProfile(opts: { project: string; team?: string | null }): string {
  const d = LINE_PROFILE_DEFAULTS;
  const q = (value: string) => JSON.stringify(value);
  return [
    `# The line for this repository (docs/architecture/line-profile.md).`,
    `# Every value is the default a repository without this file gets, except`,
    `# the project. Change what differs; \`cast line profile\` shows what is in force.`,
    `[line]`,
    opts.team ? `team = ${q(opts.team)}` : `# team = "..."                 # workspace for writes from this repo`,
    `project = ${q(opts.project)}`,
    `# principles = ["docs/line/principles.md"]   # this project's own, read after the shared set`,
    `prompting = ${q(d.prompting)}`,
    `size_budget = ${d.size_budget}                  # changed lines before a run returns to plan`,
    `watch_days = ${d.watch_days}`,
    ``,
    `[line.commands]                    # run from the run's worktree; $vars expand`,
    `check = ${q(d.commands.check)}           # exits 0 when the branch is sound`,
    `# prove = "..."                    # exits 0 only when the miss is shown; writes $run_dir/proven.json`,
    `# eval = "..."                     # writes $run_dir/reps.json`,
    `# ship = "..."                     # lands the change and prints what is true now`,
    `# preview = "..."                  # brings the branch up for a person; last stdout line is JSON with "url"`,
    `# preview_down = "..."             # frees that preview once its card is answered`,
    ``,
    `[line.caps]`,
    `cards = ${d.caps.cards}                          # open cards per person, across their lines`,
    ``,
    `[line.merge]                       # what Ship does once a pull request is green`,
    `auto = ${d.merge!.auto}                       # true: Ship on a task or session merges too; false: only Ship on the PR page merges`,
    `method = ${q(d.merge!.method)}`,
    ``,
    `# [line.deploy]                    # the deploy stage: sends the shipped fixes waiting to go out, together`,
    `# command = "..."                  # the team's deploy path, run from the repository root; $sha, $deploy, $actor expand`,
    `# target = "production"           # the surface or environment its deploy markers name`,
    `# trigger = "person"              # who starts it: person (the Deploy button), or role (the role below, within its deploy grant's daily limit)`,
    `# role = "release"                 # with trigger = "role": the role that deploys`,
    `# ci = "..."                       # each step a command, run in order around the send (CI, Send, Gate, Roll out, Live); one left out passes`,
    `# gate = "..."`,
    `# rollout = "..."`,
    `# live = "..."`,
    ``,
    `# [[line.finders]]                 # what this project listens to; one table per finder`,
    `# id = "lessons"`,
    `# source = "lesson"`,
    `# kind = "cohesion"`,
    `# fingerprint = "lesson:<rule>"`,
    `# runs = "the weekly lessons routine"`,
    `# opens_causes = true             # a finding no problem holds opens one; otherwise it stays a finding`,
    `# label = "Lessons"                # what a person calls it`,
    `# what = "A lesson a finished run wrote down"`,
    `# group = "pipeline"               # conversations, people, product or pipeline`,
    ``,
  ].join("\n");
}
