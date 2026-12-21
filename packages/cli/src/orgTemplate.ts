import { Option, type Command } from "commander";
import type { OrgInitDeps } from "./orgInit.js";
import { readStdinBody } from "./sendBody.js";
import { LEARNING_OPT_IN_LABEL, LEARNING_OPT_IN_SENTENCE } from "@codecast/shared/contracts/orgTemplateLearningOptIn";

export function registerOrgTemplateCommands(program: Command, deps: OrgInitDeps): void {
  const org = program.commands.find((c) => c.name() === "org");
  if (!org) throw new Error("Register the org group before template commands");
  const template = org.command("template").description("Inspect and install pinned folder templates through human org proposals");
  const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  const context = (command: Command) => command.option("--dir <path>", "Existing project checkout", process.cwd()).option("--team <name|id>", "Explicit team workspace (mutually exclusive with --personal)").option("--personal", "Explicit personal workspace").option("--json", "Machine-readable output");
  template.command("inspect <folder>").description("Validate a release folder without installing it").option("--json", "Machine-readable output").action(async (folder: string) => {
    const { readArtifact } = await import("./orgTemplateArtifact.js");
    const artifact = readArtifact(folder);
    output({ ...artifact.manifest, root: artifact.root, hash: artifact.hash, files: [...artifact.files.keys()] });
  });
  context(template.command("install <folder>").description("Post one role proposal and stop for the human answer"))
    .option("--dry-run", "Verify release, exact project/workspace and proposed bindings without writing")
    .requiredOption("--instance <slug>", "Unique instance name in this checkout")
    .requiredOption("--project <id>", "Exact existing project id")
    .option("--session <id>", "Proposing session UUID (default: current session)")
    .option("--adopt <routine=tr-N>", "Record an existing external trigger without changing it", (value: string, all: string[]) => [...all, value], [])
    .option("--reports-to <me|@handle>", "Who the role reports to (default me). Required as the project's lead when the project already has one")
    .option("--input <key=value>", "Answer one of the template's inputs (repeatable); secrets are bound on the host, never answered here", (value: string, all: string[]) => [...all, value], [])
    .action(async (folder: string, options: any) => {
      const { installTemplate, quoteTemplateArg } = await import("./orgTemplateRun.js");
      const receipt = await installTemplate(deps, folder, options.instance, options);
      const workspace = receipt.workspace.kind === "team" ? `--team ${quoteTemplateArg(receipt.workspace.id)}` : "--personal";
      if (options.dryRun) { output({ dryRun: true, receipt, next: "Review this proposal, then rerun without --dry-run to post its human decision" }); return; }
      output({ ...receipt, next: `Answer ${receipt.stack.decisionId}, then run cast org template reconcile ${quoteTemplateArg(receipt.instance)} --dir ${quoteTemplateArg(receipt.project.dir)} ${workspace}` });
    });
  context(template.command("status <instance>").description("Verify the pinned artifact and report live bindings without changes"))
    .action(async (instance: string, options: any) => output(await (await import("./orgTemplateRun.js")).templateStatus(deps, instance, options)));
  context(template.command("reconcile <instance>").description("Apply a human answer, verify the standing session, create routines gated and paused"))
    .option("--adopt <routine=tr-N>", "Record an existing external trigger without changing it", (value: string, all: string[]) => [...all, value], [])
    .action(async (instance: string, options: any) => {
      const runtime = await import("./orgTemplateRun.js");
      await runtime.reconcileTemplate(deps, instance, options);
      output(await runtime.templateStatus(deps, instance, options));
    });
  context(template.command("bind <instance>").description("Host step after approval: write the instance file from the answers, bind secret inputs to files on this machine, find or create the ledger tasks"))
    .option("--secret <key=path>", "Bind a secret input to a file on this host (repeatable); the path is recorded by hash, its contents never leave the machine", (value: string, all: string[]) => [...all, value], [])
    .option("--to <version>", "Move the instance to this published release first; without it, an upgrade accepted on the server (a person's Update, or the publisher's canary rollout) is performed")
    .addOption(new Option("--update-policy <policy>", "How new releases reach this instance: manual, stable (offered as an Update) or canary (the publisher updates it, and the release is promoted once it runs clean here)").choices(["manual", "stable", "canary"]))
    .action(async (instance: string, options: any) => {
      const { bindTemplate } = await import("./orgTemplateRun.js");
      console.log(JSON.stringify(await bindTemplate(deps, instance, options), null, 2));
    });
  context(template.command("evidence <instance> <check>").description("Record one observed check for this instance; the latest record per check decides readiness"))
    .requiredOption("--status <pass|fail>", "What was observed")
    .requiredOption("--source <href>", "A link or codecast short id a person can open")
    .option("--detail <key=value>", "A fact of the observation (repeatable)", (value: string, all: string[]) => [...all, value], [])
    .action(async (instance: string, check: string, options: any) => {
      const { evidenceTemplate } = await import("./orgTemplateRun.js");
      console.log(JSON.stringify(await evidenceTemplate(deps, instance, check, options), null, 2));
    });
  context(template.command("report <instance> <key=value...>").description("Write scoreboard values the template declares, each with its source"))
    .requiredOption("--source <href>", "A link or codecast short id a person can open")
    .option("--observed-at <iso>", "When the values were observed (default: now)")
    .action(async (instance: string, entries: string[], options: any) => {
      const { reportTemplate } = await import("./orgTemplateRun.js");
      console.log(JSON.stringify(await reportTemplate(deps, instance, entries, options), null, 2));
    });
  context(template.command("setup <instance> [id]").description("List the setup items, or mark one done, skipped or open"))
    .option("--done", "Mark the item done").option("--skip", "Mark the item skipped").option("--open", "Reopen the item")
    .option("--evidence <href>", "What shows it is done (required for the role's own items)")
    .action(async (instance: string, id: string | undefined, options: any) => {
      const { setupTemplate } = await import("./orgTemplateRun.js");
      console.log(JSON.stringify(await setupTemplate(deps, instance, id, options), null, 2));
    });
  context(template.command("lesson <instance> <body>").description("Send a lesson to the template's publisher: a row on the template they review and may release; '-' reads the body from stdin"))
    .option("--evidence <label=link>", "A link or short id a person can open (repeatable)", (value: string, all: string[]) => [...all, value], [])
    .action(async (instance: string, body: string, options: any) => {
      const { lessonTemplate } = await import("./orgTemplateRun.js");
      const text = body === "-" ? readStdinBody() : body;
      console.log(JSON.stringify(await lessonTemplate(deps, instance, text, options), null, 2));
    });
  context(template.command("lessons <template>").description("Lessons filed on a template, for its publisher; with --instance, the lessons from one instance in this checkout and where each stands"))
    .option("--codecast", "Read as Codecast, the publisher of its templates (its admins only)")
    .option("--instance", "The argument is an instance in this checkout: list the lessons that came from it")
    .option("--status <open|accepted|declined|released>", "Only lessons in this state")
    .action(async (target: string, options: any) => output(await (await import("./orgTemplateRun.js")).listLessons(deps, target, options)));
  template.command("lesson-status <id...>").description("The publisher's verdict on lessons: accepted into a draft, declined, or released in a version")
    .option("--accept", "Folded into the next release").option("--decline", "Not acted on").option("--released-in <version>", "Shipped in this stable version").option("--json", "Machine-readable output")
    .action(async (ids: string[], options: any) => output(await (await import("./orgTemplateRun.js")).setLessonStatus(deps, ids, options)));
  template.command("learning [on|off]").description(`${LEARNING_OPT_IN_LABEL}: show the workspace's choice, or set it (a team admin's choice: an agent session is refused and asks with cast decide --run). ${LEARNING_OPT_IN_SENTENCE}`)
    .option("--team <name|id>", "Team workspace").option("--personal", "Personal workspace").option("--session <id>", "Calling session (default: current)").option("--json", "Machine-readable output")
    .action(async (set: string | undefined, options: any) => {
      if (set !== undefined && set !== "on" && set !== "off") throw new Error("Give on or off, or nothing to read the current choice");
      const state = (await (await import("./orgTemplateRun.js")).templateLearning(deps, set, options)) as any;
      if (options.json) { output(state); return; }
      console.log(`${LEARNING_OPT_IN_LABEL}: ${state.enabled ? "on" : "off"}${state.changed_by ? ` (set by ${state.changed_by}, ${new Date(state.changed_at).toISOString().slice(0, 10)})` : ""}`);
      console.log(LEARNING_OPT_IN_SENTENCE);
    });
  // The learning loop's publisher side (org-hire.md H12): Codecast's admins, on the machine with the template folders.
  const learn = template.command("learn").description("The learning loop, for the publisher of Codecast's templates: read opted-in instances into lessons, see when a draft or a promotion is due, move canary instances");
  learn.command("pass <template>").description("Read each opted-in instance of the template on the server and file generalized lessons; prints what was filed and counts, never a session's words")
    .option("--json", "Machine-readable output")
    .action(async (id: string) => {
      const result = await (await import("./orgTemplateLearn.js")).learnPass(deps, id);
      output(result);
      if (result.read > 0 && result.failed === result.read) { console.error(`Every model call of the pass failed; nothing was learned. The model API said: ${result.errors?.length ? result.errors.join("; ") : "nothing (no reason came back)"}`); process.exitCode = 1; }
    });
  learn.command("status <template>").description("Open lessons, whether a draft is due and its next version, the canary release with its instances and whether it ran clean")
    .option("--json", "Machine-readable output")
    .action(async (id: string) => output(await (await import("./orgTemplateLearn.js")).learnStatus(deps, id)));
  learn.command("due").description("Whether the loop has anything to do across Codecast's templates; exits 1 when nothing is due (a trigger's --precheck)")
    .option("--json", "Machine-readable output")
    .action(async () => {
      const result = await (await import("./orgTemplateLearn.js")).learnDue(deps);
      output(result);
      if (!result.due) process.exitCode = 1;
    });
  learn.command("rollout <template>").description("Move the instances that follow canary to the canary release: each gets the upgrade and its host step queued on its machine")
    .option("--json", "Machine-readable output")
    .action(async (id: string) => output(await (await import("./orgTemplateLearn.js")).learnRollout(deps, id)));
  learn.command("promote <template>").description("Make the canary release stable once learn status says it ran clean: the published release itself, whatever the template folder holds now")
    .option("--json", "Machine-readable output")
    .action(async (id: string) => output(await (await import("./orgTemplateLearn.js")).learnPromote(deps, id)));
  template.command("publish <folder...>").description("Publish release folders as templates under a workspace, or as Codecast for every workspace; several folders publish in one run (a gallery: packs/*)")
    .option("--team <name|id>", "Publishing team workspace").option("--personal", "Publish under your personal workspace").option("--codecast", "Publish as Codecast (its admins only)")
    .option("--status <draft|canary|stable>", "Release status", "draft").option("--changelog <text>", "What changed in this version; '-' reads stdin; default: the folder's CHANGELOG.md")
    .option("--review-project <id>", "Where this template's lessons are reviewed").option("--dry-run", "Say each folder's class and whether publish would accept its version; uploads and writes nothing")
    .option("--json", "Machine-readable output: every folder's row, with its changes")
    .action(async (folders: string[], options: any) => {
      const { publishTemplates } = await import("./orgTemplateRun.js");
      const changelog = options.changelog === "-" ? readStdinBody() : options.changelog;
      // Each folder publishes on its own; its class is the server's diff against the release before it.
      const rows = await publishTemplates(deps, folders, { ...options, changelog });
      if (options.json) output(rows);
      else for (const r of rows) console.log(r.error ? `${r.folder}: refused: ${r.error}` : `${r.template_id}@${r.version}: ${r.dry_run ? `would be ${r.action}` : r.action}, a ${r.class} release (${r.folder})`);
      if (rows.some((r) => r.error)) process.exitCode = 1;
    });
  const publisher = (command: Command) => command.option("--team <name|id>", "The publishing team workspace").option("--personal", "Your personal workspace").option("--codecast", "As Codecast (its admins only)").option("--json", "Machine-readable output");
  publisher(template.command("yank <template> <version>").description("Withdraw a release: no catalog, hire or update offers it again, latest falls back to the newest release left, and instances on it are offered that fallback as a rollback"))
    .requiredOption("--reason <text>", "Why it is withdrawn; the instances on it read this")
    .action(async (id: string, version: string, options: any) => output(await (await import("./orgTemplateRun.js")).yankRelease(deps, id, version, options)));
  publisher(template.command("retire <template>").description("Hide a template from every catalog; the roles hired from it keep running on their releases"))
    .option("--reason <text>", "Why, for the record").option("--undo", "Offer it in the catalog again")
    .action(async (id: string, options: any) => output(await (await import("./orgTemplateRun.js")).retireTemplate(deps, id, options)));
  template.command("catalog").description("The templates this workspace may hire: its own and Codecast's")
    .option("--team <name|id>", "Team workspace").option("--personal", "Personal workspace").option("--json", "Machine-readable output")
    .action(async (options: any) => {
      const { catalogTemplates } = await import("./orgTemplateRun.js");
      console.log(JSON.stringify(await catalogTemplates(deps, options), null, 2));
    });
  context(template.command("activate <instance> <routine>").description("Turn on a paused routine now; bind, reconcile and status turn on each ready one by themselves"))
    .action(async (instance: string, routine: string, options: any) => {
      const { activateTemplateRoutine } = await import("./orgTemplateRun.js");
      console.log(JSON.stringify(await activateTemplateRoutine(deps, instance, routine, options), null, 2));
    });
  context(template.command("cutover <instance> [routine...]").description("Replace adopted triggers with the template's own routines: same cadence, the adopted trigger paused and kept; default every adopted routine"))
    .action(async (instance: string, routines: string[], options: any) => output(await (await import("./orgTemplateRun.js")).cutoverTemplate(deps, instance, routines ?? [], options)));
  context(template.command("upgrade <instance> <folder>").description("Preview a release change; --apply advances this instance only"))
    .option("--apply", "Apply the reviewed release change, preserving role and external trigger state")
    .action(async (instance: string, folder: string, options: any) => output(await (await import("./orgTemplateRun.js")).upgradeTemplate(deps, instance, folder, options)));
  // The tools a template ships (org-templates.md "Tools a template ships").
  template.command("tools <instance>").description("The tools this instance's release ships: each one's line, how to use it, and programs this host lacks for it")
    .option("--dir <path>", "Existing project checkout", process.cwd()).option("--json", "Machine-readable output")
    .action(async (instance: string, options: any) => {
      const listed = (await import("./orgTemplateTools.js")).listTools(instance, options);
      if (options.json) { output(listed); return; }
      if (!listed.tools.length) { console.log(`${listed.release} ships no tools.`); return; }
      console.log(`${listed.release}${listed.draft ? ` (draft at ${listed.draft})` : ""}`);
      for (const t of listed.tools) console.log(`\n${t.id} (${t.kind}): ${t.summary}\n  ${t.use}${t.missing.length ? `\n  missing on this host: ${t.missing.join(", ")}` : ""}`);
    });
  template.command("run <instance> <tool> [args...]").description("Run a command tool from the instance's pinned release, in the project checkout; put the tool's own flags after --")
    .option("--dir <path>", "Existing project checkout", process.cwd()).option("--draft", "Run it from the instance's draft instead, to try an edit")
    .action(async (instance: string, tool: string, args: string[], options: any) => {
      process.exitCode = (await import("./orgTemplateTools.js")).runTool(instance, tool, args ?? [], options);
    });
  template.command("edit <instance>").description("Start a draft of this instance's release: a writable copy to change its tools, prompts or charter in")
    .option("--dir <path>", "Existing project checkout", process.cwd()).option("--reset", "Throw the draft away and copy the pinned release again").option("--json", "Machine-readable output")
    .action(async (instance: string, options: any) => {
      const draft = (await import("./orgTemplateTools.js")).editTemplate(instance, options);
      if (options.json) output(draft);
      else console.log(`${draft.created ? "Draft of" : "Draft already open for"} ${draft.from}: ${draft.draft}\n${draft.next}`);
    });
  template.command("diff <instance>").description("What the draft changes against the pinned release: files, the release class, the version it will carry")
    .option("--dir <path>", "Existing project checkout", process.cwd()).option("--patch", "Include the unified diff").option("--json", "Machine-readable output")
    .action(async (instance: string, options: any) => {
      const diff = (await import("./orgTemplateTools.js")).diffTemplate(instance, options);
      if (options.json) { output(diff); return; }
      if (!diff.class) { console.log(`The draft is the same as ${diff.from}.`); return; }
      for (const [mark, files] of [["+", diff.added], ["~", diff.changed], ["-", diff.removed]] as const) for (const f of files) console.log(`${mark} ${f}`);
      console.log(`\nA ${diff.class} change from ${diff.from}: releases as ${diff.version}${diff.class === "authority" ? ", which a person publishes" : ""}. ${diff.why.join("; ")}`);
      if (diff.patch) console.log(`\n${diff.patch}`);
    });
  context(template.command("release <instance>").description("Publish the draft as the template's next version (in this workspace's own copy) and move this instance onto it; a person publishes changes to what the role may do"))
    .option("--changelog <text>", "What changed and why; '-' reads stdin")
    .option("--codecast", "Release into Codecast's library (its admins only)")
    .action(async (instance: string, options: any) => {
      const changelog = options.changelog === "-" ? readStdinBody() : options.changelog;
      const result = await (await import("./orgTemplateTools.js")).releaseDraft(deps, instance, { ...options, changelog });
      if (options.json) { output(result); return; }
      console.log(`${result.from} -> ${result.to}, a ${result.class} release in ${result.workspace === "codecast" ? "Codecast's library" : "this workspace's copy"}; ${instance} now runs it.`);
      if (result.lesson) console.log("Filed upstream as a lesson on Codecast's template.");
      if (result.lesson_error) console.log(`Not filed upstream: ${result.lesson_error}`);
    });
  context(template.command("instructions <instance> <routine>").description("Return verified runtime instructions (routine may be charter, or setup:<id> for a setup step's guide filled in for this instance)"))
    .action(async (instance: string, routine: string, options: any) => console.log(await (await import("./orgTemplateRun.js")).templateInstructions(deps, instance, routine, options)));
}
