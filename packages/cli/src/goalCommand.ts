// `cast goal`: loaded only when argv names it (commandGroups.ts), so its
// commands and the goal contract are off every other command's bill.
//
// A goal the company is trying to reach, carried by projects, with one owner
// (docs/architecture/initiatives-projects-role-page.md I1). The word a person
// reads is "goal" (the top one is the mission); the data and the wire keep
// their older name, initiative, so `cast initiative` and `cast in` stay as
// aliases. `update` posts an update (how it is going); `set` changes the
// fields; `milestone`, `ask`, `answer`, `decide` and `source` each write one
// entry of the intent record (I5) through the record's one door.
import type { Command } from "commander";
import { workspaceScope, type Workspace } from "./resolveWorkspace.js";
import { c, fmt } from "./colors.js";
import { choiceOption, collectRepeatable, exitNotFound, NONE } from "./argChecks.js";
import { commandGroup } from "./commandGroupLookup.js";
import type { GroupDeps } from "./commandGroupTypes.js";
import { readStdinBody, stdinText } from "./sendBody.js";
import { SOURCE_NEEDED, answerWrite, healthText, initiativeLine, initiativeShowLines, liveSeries, metricRecordLine, milestoneWrite, parseInitiativeHealth, pickRecordEntry, readDayArg, readMilestoneArg, readMomentArg, readSourceArg, recordVerb, recordWriteLines, removeWrite, saidWrite, scopeSentence, sourceFillIn, sourceWrite, unread, type Read, type RecordWrite } from "./initiativeCommand.js";
import { INITIATIVE_RECORD_LISTS, INITIATIVE_STATUSES, metricReadings, metricTrends, parseMetricSpec, type IntentSource } from "@codecast/shared/contracts/initiative";
import { metricWindowNoiseError } from "@codecast/shared/contracts/metricStanding";

/** What `cast goal` asks index.ts for beyond the backend deps. */
export interface GoalDeps {
  cliPost: (urlPath: string, body: Record<string, any>) => Promise<any>;
  tryCliPost: (urlPath: string, body: Record<string, any>) => Promise<any | null>;
  resolveProjectId: (ref: string, team?: string) => Promise<string>;
  readWorkspace: (explicitTeam?: string) => Promise<Workspace>;
  writeWorkspace: (explicitTeam?: string) => Promise<Workspace>;
  printJson: (value: unknown) => void;
  formatRelativeTime: (timestamp: string | number) => string;
  projectIcons: Record<string, string>;
}

// An argument read by the pure half (initiativeCommand.ts), or the exit that says why it could not be.
function initiativeArg<T>(read: Read<T>): T {
  if (unread(read)) { console.error(read.error); process.exit(1); }
  return read as T;
}

// "Weekly active teams=1000" is a metric with its target, "@mw-N" reads it
// live from a series, "window 3w noise poisson" reads it over a window with a
// noise band, "guardrail" marks one (parseMetricSpec); 'none' clears.
export function initiativeMetricsArg(raw: string[], flag = "--metric"): Array<{ name: string; target: string; series?: string; guardrail?: boolean; window?: string; noise?: string }> {
  if (raw.length === 1 && NONE(raw[0])) return [];
  return raw.map((entry) => {
    const spec = parseMetricSpec(entry);
    if (!spec) { console.error(`Invalid ${flag} "${entry}": use name=target, like "Weekly active teams=1000" or "Dollars per intro=under $250 @mw-12"`); process.exit(1); }
    // A window or noise word that did not read as one stays in the target; say so when it was surely meant as one.
    const meant = spec.target.match(/\b(window)\s+(\d\S*(?:\s+\S+)?)|\b(noise)\s+((?:poisson|poison|binomial|aa)\S*)/i);
    const bad = meant ? metricWindowNoiseError(meant[1] ? meant[2] : null, meant[3] ? meant[4] : null) : metricWindowNoiseError(spec.window, spec.noise);
    if (bad) { console.error(`Invalid ${flag} "${entry}": ${bad}`); process.exit(1); }
    return spec;
  });
}

export function registerGoalCommand(program: Command, deps: GroupDeps): void {
  const { detectCurrentSessionId } = deps;
  const { cliPost, tryCliPost, resolveProjectId, readWorkspace, writeWorkspace, printJson, formatRelativeTime, projectIcons } = deps.goal;

  const initiativeCmd = program
    .command("goal")
    .aliases(["initiative", "in"])
    .description(commandGroup("goal").description)
    .showHelpAfterError(true);

  // 'none' on the command line clears a value: the pure half takes it as null.
  const initiativeCleared = (text: string | undefined): string | null | undefined => (NONE(text) ? null : text);

  // A target is a calendar day, stored through the shared pair the web reads
  // with, and so is a milestone's --date. When something was said, reached or
  // observed is a moment (readMomentArg), never a day stamp.
  function initiativeTargetArg(text: string): number | null {
    return NONE(text) ? null : initiativeArg(readDayArg(text, "--target", true));
  }

  // A source as a person types one: an address, the words said, or both.
  const initiativeSourceArg = (text: string): IntentSource => initiativeArg(readSourceArg(text) ?? { error: SOURCE_NEEDED });

  // One write of the intent record (the wire is initiatives.record's op), signed
  // by the calling session so a role's entry carries the role's handle. An entry
  // that is there is named after one read of the goal; a miss prints what the
  // goal holds and the command to type next.
  async function initiativeWrite(ref: string, built: Read<RecordWrite>): Promise<void> {
    const write = initiativeArg(built);
    const { list } = write.op;
    const sessionId = detectCurrentSessionId();
    const post = (op: RecordWrite["op"]) => cliPost("/cli/initiatives/record", { id: ref, ...op, ...(sessionId ? { session_id: sessionId } : {}) });
    let op = write.op;
    if (write.pick) {
      const row = await cliPost("/cli/initiatives/get", { id: ref });
      if (!row) { console.error("Goal not found (or not visible to you)"); process.exit(1); }
      op = { ...op, key: initiativeArg(pickRecordEntry(row, list, write.pick.text, write.pick)).key };
    }
    let result = await post(op);
    let verb = recordVerb(write, result);
    // A source whose address was already there: what was typed now fills what the entry lacks.
    const fill = sourceFillIn(write, result);
    if (fill.write) {
      result = await post(fill.write.op);
      verb = recordVerb(fill.write, result);
    }
    for (const line of recordWriteLines(c, verb, result, list)) console.log(line);
    if (fill.kept.length) console.log(`  ${c.dim}Kept as the record already says: ${fill.kept.join(", ")}${c.reset}`);
  }

  // A person writes a health as "on track"; the wire says on_track.
  function initiativeHealthArg(text: string): string {
    const health = parseInitiativeHealth(text);
    if (!health) { console.error(`Invalid --health "${text}": on_track, at_risk, or off_track`); process.exit(1); }
    return health;
  }

  async function initiativeProjectIds(refs: string[] | undefined, team?: string): Promise<string[] | undefined> {
    if (!refs?.length) return undefined;
    const ids: string[] = [];
    for (const ref of refs) ids.push(await resolveProjectId(ref, team));
    return ids;
  }

  // What a write answered, in one line, plus what happened to the owner role's
  // scope (the person is told once, in the same breath).
  function printInitiativeWrite(verb: string, result: any, detail?: any): void {
    const row = detail ?? result.row ?? {};
    console.log(`${c.green}ok${c.reset} ${verb} ${c.cyan}${result.short_id}${c.reset}: ${row.title ?? ""}`);
    const titles = new Map<string, string>((row.projects ?? []).map((p: any) => [String(p._id), p.title]));
    const sentence = scopeSentence(row.owner_label, result.scope, (id) => titles.get(id) ?? id);
    if (sentence) console.log(`  ${c.dim}${sentence}${c.reset}`);
  }

  initiativeCmd
    .command("create")
    .description("Create a goal")
    .argument("<title>", stdinText("Goal title"))
    .option("-d, --description <text>", stdinText("Purpose, scope and context"))
    .option("--owner <who>", "Who drives it: me, @handle (a role first, then a person), or or-N")
    .option("--status <status>", "proposed (default), planned, active, completed, cancelled", choiceOption(INITIATIVE_STATUSES))
    .option("--target <date>", "Target date (YYYY-MM-DD)")
    .option("--priority <p>", "p0, p1, p2, p3")
    .option("--project <ref>", "A project it carries (repeatable): id, short id or title substring", collectRepeatable)
    .option("--parent <in-N>", "The top level goal this one feeds (one level)")
    .option("--metric <name=target>", "A number the goal is measured by, with its target (repeatable, at most four): \"Weekly active teams=1000\"; add @mw-N to read it live from a series, window 3w noise poisson to read it over a window with a noise band (noise: poisson, binomial:<n or mw-N>, aa:<sd>), and guardrail for a number the work must not make worse", collectRepeatable)
    .option("--why <text>", stdinText("Why it matters"))
    .option("--done-when <text>", stdinText("What done looks like: the sentence a result is checked against"))
    .option("--milestone <title[=YYYY-MM-DD]>", "A step on the way, with the day it is due (repeatable): \"Private beta open=2026-11-01\"", collectRepeatable)
    .option("--source <ref>", "Where the goal was stated (repeatable): call:<id>#<line>, chat:<id>, doc:<id>, a session short id with an optional :line, ct-N, pl-N, a link, or the words said", collectRepeatable)
    .option("--labels <labels>", "Comma-separated labels")
    .option("--team <name|id|personal>", "Workspace to create in (default: this session's own, else the active team)")
    .action(async (title: string, options: any) => {
      // Read every argument before the workspace is resolved, so a mistyped one costs no call.
      const milestones = options.milestone?.map((m: string) => initiativeArg(readMilestoneArg(m)));
      const sources = options.source?.map(initiativeSourceArg);
      const ws = await writeWorkspace(options.team);
      const body: Record<string, any> = { title, ...workspaceScope(ws) };
      if (options.metric) body.metrics = initiativeMetricsArg(options.metric);
      if (options.why) body.why = options.why;
      if (options.doneWhen) body.done_when = options.doneWhen;
      if (milestones) body.milestones = milestones;
      if (sources) body.sources = sources;
      if (options.description) body.description = options.description;
      if (options.owner) body.owner = options.owner;
      if (options.status) body.status = options.status;
      if (options.target) body.target_date = initiativeTargetArg(options.target);
      if (options.priority) body.priority = options.priority;
      if (options.parent) body.parent_initiative_id = options.parent;
      if (options.labels) body.labels = options.labels.split(",").map((s: string) => s.trim());
      const project_ids = await initiativeProjectIds(options.project, options.team);
      if (project_ids) body.project_ids = project_ids;
      const result = await cliPost("/cli/initiatives/create", body);
      printInitiativeWrite("Created goal", result, await tryCliPost("/cli/initiatives/get", { id: result.id }));
    });

  initiativeCmd
    .command("ls")
    .alias("list")
    .description("List goals by status, with owner, health, target and progress")
    .option("--team <name|id|personal>", "Workspace to list: a team, or personal (default: every workspace you belong to)")
    .option("-s, --status <status>", "Filter by status: proposed, planned, active, completed, cancelled", choiceOption(INITIATIVE_STATUSES))
    .option("--json", "Output as JSON")
    .action(async (options: any) => {
      const body: Record<string, any> = {};
      if (options.status) body.status = options.status;
      if (options.team) Object.assign(body, workspaceScope(await readWorkspace(options.team)));
      const rows = await cliPost("/cli/initiatives/list", body);
      if (options.json) { printJson(rows); return; }
      if (!Array.isArray(rows) || rows.length === 0) {
        console.log(fmt.muted("No goals yet. Create one with: cast goal create \"Title\" --owner @role --project <ref>"));
        return;
      }
      // By status in the order a goal moves through them, active first.
      const order = ["active", "planned", "proposed", "completed", "cancelled"];
      rows.sort((a: any, b: any) => order.indexOf(a.status) - order.indexOf(b.status) || a.short_id.localeCompare(b.short_id, undefined, { numeric: true }));
      for (const row of rows) console.log(initiativeLine(c, row));
      console.log(fmt.muted(`\n  ${rows.length} goals`));
    });

  initiativeCmd
    .command("show")
    .description("Show a goal whole: why, what done looks like, owner, metrics with their trend, milestones, questions, decisions, sources, projects, updates")
    .argument("<in-N>", "Goal short id or id")
    .option("--json", "Output as JSON")
    .action(async (ref: string, options: any) => {
      const [row, levels] = await Promise.all([cliPost("/cli/initiatives/get", { id: ref }), tryCliPost("/cli/envs/goal-levels", { goal: ref })]);
      if (!row) exitNotFound("goal", ref, "cast goal ls");
      if (options.json) { printJson({ ...(levels ? { ...row, env_levels: levels.levels } : row), readings: metricReadings(row, liveSeries(row)) }); return; }
      const { goalLevelLines, localEnvTitles } = await import("./envCommand.js");
      const envLines = levels ? goalLevelLines(c, levels.levels, row.short_id, Date.now(), localEnvTitles()) : [];
      for (const line of initiativeShowLines(c, row, { ago: formatRelativeTime, projectIcons: projectIcons, afterMetrics: envLines })) console.log(line);
    });

  initiativeCmd
    .command("envs")
    .description("The environments that predict a goal, by level; set, add or remove L<n>=<product>/<name>")
    .argument("<in-N>", "Goal")
    .argument("[action]", "set, add, remove")
    .argument("[envs...]", "L<n>=<env key>")
    .option("--allow-undeclared", "Name an env another repo declares")
    .option("--json", "Output as JSON")
    .action(async (ref: string, action: string | undefined, envs: string[], options: any) => {
      const { goalEnvsAction } = await import("./envCommand.js");
      await goalEnvsAction((path, body) => cliPost(path, body), ref, action, envs ?? [], { allowUndeclared: options.allowUndeclared, json: options.json });
    });

  initiativeCmd
    .command("update")
    .description("Post an update: how the goal is going, in the owner's words")
    .argument("<in-N>", "Goal short id or id")
    .argument("[body]", stdinText("The update: how the goal is going"))
    .option("--health <h>", "on_track, at_risk, or off_track (default: as the last update said)")
    .action(async (ref: string, bodyArg: string | undefined, options: any) => {
      const text = bodyArg !== undefined ? bodyArg : process.stdin.isTTY ? "" : readStdinBody();
      if (!text.trim()) { console.error("Empty update: pass text or '-' with a heredoc"); process.exit(1); }
      const body: Record<string, any> = { id: ref, body: text };
      if (options.health) body.health = initiativeHealthArg(options.health);
      const sessionId = detectCurrentSessionId();
      if (sessionId) body.session_id = sessionId;
      const result = await cliPost("/cli/initiatives/post", body);
      console.log(`${c.green}ok${c.reset} Posted an update to ${c.cyan}${ref}${c.reset}: ${healthText(c, result.row.health)}`);
    });

  initiativeCmd
    .command("add-project")
    .description("Add a project to a goal (an owner role gains it in its scope)")
    .argument("<in-N>", "Goal short id or id")
    .argument("<project>", "Project id, short id or title substring")
    .option("--team <name|id|personal>", "Workspace the project title is matched in")
    .action(async (ref: string, project: string, options: any) => {
      const result = await cliPost("/cli/initiatives/add-project", { id: ref, project_id: await resolveProjectId(project, options.team) });
      printInitiativeWrite(result.added ? "Added a project to" : "Already in", result, await tryCliPost("/cli/initiatives/get", { id: result.id }));
    });

  initiativeCmd
    .command("remove-project")
    .description("Remove a project from a goal (the owner role's scope is left as it is)")
    .argument("<in-N>", "Goal short id or id")
    .argument("<project>", "Project id, short id or title substring")
    .option("--team <name|id|personal>", "Workspace the project title is matched in")
    .action(async (ref: string, project: string, options: any) => {
      const result = await cliPost("/cli/initiatives/remove-project", { id: ref, project_id: await resolveProjectId(project, options.team) });
      printInitiativeWrite(result.removed ? "Removed a project from" : "Not in", result);
    });

  initiativeCmd
    .command("set")
    .description("Change a goal's fields")
    .argument("<in-N>", "Goal short id or id")
    .option("--title <text>", stdinText("New title"))
    .option("-d, --description <text>", stdinText("New description ('none' clears)"))
    .option("--status <status>", "proposed, planned, active, completed, cancelled", choiceOption(INITIATIVE_STATUSES))
    .option("--owner <who>", "me, @handle, or or-N ('none' clears)")
    .option("--target <date>", "Target date (YYYY-MM-DD; 'none' clears)")
    .option("--priority <p>", "p0, p1, p2, p3 ('none' clears)")
    .option("--parent <in-N>", "The top level goal this one feeds ('none' clears)")
    .option("--metric <name=target>", "The numbers the goal is measured by, with targets (repeatable, at most four; replaces; 'none' clears): add @mw-N to read one live from a series, window 3w noise poisson to read it over a window with a noise band, guardrail to mark one", collectRepeatable)
    .option("--why <text>", stdinText("Why it matters ('none' clears)"))
    .option("--done-when <text>", stdinText("What done looks like: the sentence a result is checked against ('none' clears)"))
    .option("--labels <labels>", "Comma-separated labels (replaces; 'none' clears)")
    .action(async (ref: string, options: any) => {
      const body: Record<string, any> = { id: ref };
      if (options.title) body.title = options.title;
      if (options.why !== undefined) body.why = NONE(options.why) ? null : options.why;
      if (options.doneWhen !== undefined) body.done_when = NONE(options.doneWhen) ? null : options.doneWhen;
      if (options.metric) body.metrics = initiativeMetricsArg(options.metric);
      if (options.description !== undefined) body.description = NONE(options.description) ? null : options.description;
      if (options.status) body.status = options.status;
      if (options.owner !== undefined) body.owner = NONE(options.owner) ? null : options.owner;
      if (options.target) body.target_date = initiativeTargetArg(options.target);
      if (options.priority !== undefined) body.priority = NONE(options.priority) ? null : options.priority;
      if (options.parent !== undefined) body.parent_initiative_id = NONE(options.parent) ? null : options.parent;
      if (options.labels !== undefined) body.labels = NONE(options.labels) ? [] : options.labels.split(",").map((s: string) => s.trim());
      if (Object.keys(body).length === 1) {
        console.error("Nothing to change: pass --title, --description, --why, --done-when, --status, --owner, --target, --priority, --parent, --metric, or --labels");
        process.exit(1);
      }
      const result = await cliPost("/cli/initiatives/update", body);
      printInitiativeWrite("Updated goal", result, await tryCliPost("/cli/initiatives/get", { id: result.id }));
    });

  // A role reports a metric's value the way a template instance reports its
  // scoreboard (`cast org template report`): key=value pairs, one source a person
  // can open, the same recordScores path on the server.
  initiativeCmd
    .command("report")
    .description("Report a metric's current value, with its source (the owner, its role, or an admin)")
    .argument("<in-N>", "Goal short id or id")
    .argument("<key=value...>", "Each metric as key=value; the key is the metric's name in snake_case (\"Weekly active teams\" is weekly_active_teams=1040)")
    .requiredOption("--source <href>", "A link or codecast short id a person can open")
    .option("--observed-at <date>", "When the value was observed: YYYY-MM-DD, or YYYY-MM-DDTHH:MM for a time (default: now)")
    .action(async (ref: string, entries: string[], options: any) => {
      const body: Record<string, any> = { id: ref, entries, source: options.source };
      if (options.observedAt) body.observed_at = initiativeArg(readMomentArg(options.observedAt, "--observed-at"));
      const sessionId = detectCurrentSessionId();
      if (sessionId) body.session_id = sessionId;
      const result = await cliPost("/cli/initiatives/report", body);
      console.log(`${c.green}ok${c.reset} Reported ${Object.keys(result.written).join(", ")} on ${c.cyan}${result.short_id}${c.reset}`);
      // Each value against its target, then which way its history is moving.
      const trends = metricTrends(result.row, liveSeries(result.row));
      for (const m of metricReadings(result.row, liveSeries(result.row))) console.log(`  ${metricRecordLine(c, m, trends[m.key])}`);
    });

  // The intent record (I5): four lists on the goal, each written one entry at a
  // time. An entry is named by its number as `show` prints it, or by its words.
  // Each command reads its arguments into one write (initiativeCommand.ts).
  initiativeCmd
    .command("milestone")
    .description("Add a milestone, or mark one reached (--done), change one (--edit) or take one off (--remove)")
    .argument("<in-N>", "Goal short id or id")
    .argument("[title]", stdinText("The milestone to add, as \"Title\" or \"Title=YYYY-MM-DD\"; with --edit, its new title"))
    .option("--date <date>", "The day it is due (YYYY-MM-DD; with --edit, 'none' clears)")
    .option("--source <ref>", "Where it was set: an address (call:<id>#<line>, a session short id, ct-N, a link) or the words said (with --edit, 'none' clears)")
    .option("--done <n|title>", "Mark a milestone reached, by its number in `show` or its title")
    .option("--at <date>", "With --done or --edit, the day it was reached: YYYY-MM-DD, or YYYY-MM-DDTHH:MM for a time (default: now; with --edit, 'none' reopens it)")
    .option("--edit <n|title>", "Change a milestone: a new title, --date, --source or --at")
    .option("--remove <n|title>", "Take a milestone off the record")
    .action(async (ref: string, title: string | undefined, options: any) => {
      await initiativeWrite(ref, milestoneWrite(ref, title, { done: options.done, edit: options.edit, remove: options.remove, date: initiativeCleared(options.date), source: initiativeCleared(options.source), at: initiativeCleared(options.at) }));
    });

  initiativeCmd
    .command("ask")
    .description("Put an open question on the record: something still undecided (--edit changes one)")
    .argument("<in-N>", "Goal short id or id")
    .argument("[question]", stdinText("The question; with --edit, its new words"))
    .option("--by <who>", "Who asks: a name or an @handle (default: you, or the role this session works as)")
    .option("--source <ref>", "Where it was asked: an address or the words said")
    .option("--edit <n|words>", "Change a question that is there: new words, --by or --source ('none' clears either)")
    .action(async (ref: string, question: string | undefined, options: any) => {
      await initiativeWrite(ref, saidWrite(ref, "questions", question, { edit: options.edit, by: initiativeCleared(options.by), source: initiativeCleared(options.source) }));
    });

  initiativeCmd
    .command("answer")
    .description("Answer an open question; it stays on the record with its answer")
    .argument("<in-N>", "Goal short id or id")
    .argument("<n|text>", "The question, by its number in `show` or its words")
    .argument("<answer>", stdinText("The answer"))
    .option("--replace", "Put this answer in place of the one an answered question has")
    .option("--at <date>", "The day it was answered: YYYY-MM-DD, or YYYY-MM-DDTHH:MM for a time (default: now)")
    .action(async (ref: string, pick: string, answer: string, options: any) => {
      await initiativeWrite(ref, answerWrite(ref, pick, answer, { replace: options.replace, at: options.at }));
    });

  initiativeCmd
    .command("decide")
    .description("Put a decision on the record: what was decided, by whom and where (--edit changes one)")
    .argument("<in-N>", "Goal short id or id")
    .argument("[decision]", stdinText("The decision; with --edit, its new words"))
    .option("--by <who>", "Who decided: a name or an @handle (default: you, or the role this session works as)")
    .option("--source <ref>", "Where it was decided: an address or the words said")
    .option("--edit <n|words>", "Change a decision that is there: new words, --by or --source ('none' clears either)")
    .action(async (ref: string, decision: string | undefined, options: any) => {
      await initiativeWrite(ref, saidWrite(ref, "decisions", decision, { edit: options.edit, by: initiativeCleared(options.by), source: initiativeCleared(options.source) }));
    });

  initiativeCmd
    .command("source")
    .description("Add where the goal was stated: who said it and where. An address already on the record gains the quote, who and when it lacks")
    .argument("<in-N>", "Goal short id or id")
    .argument("<ref>", "call:<id>#<line>, chat:<id>, doc:<id>, a session short id with an optional :line, ct-N, pl-N, a link, or the words said")
    .option("--quote <text>", stdinText("The words as said"))
    .option("--by <name>", "Who said it: a name or an @handle")
    .option("--at <date>", "When it was said: YYYY-MM-DD, or YYYY-MM-DDTHH:MM for a time")
    .action(async (ref: string, source: string, options: any) => {
      await initiativeWrite(ref, sourceWrite(source, { quote: options.quote, by: options.by, at: options.at }));
    });

  // The one way to take a question, a decision or a source back off the record.
  initiativeCmd
    .command("record")
    .description("Remove one entry from a goal's record")
    .argument("<in-N>", "Goal short id or id")
    .requiredOption("--list <list>", INITIATIVE_RECORD_LISTS.join(", "))
    .requiredOption("--remove <n|key>", "The entry, by its number in `show`, its key (a source's address) or its words")
    .action(async (ref: string, options: any) => {
      await initiativeWrite(ref, removeWrite(ref, options.list, options.remove));
    });
}
