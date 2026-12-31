// `cast change`: a code change as its own object, chg-N (docs/architecture/changes.md CH13, CH16). Its stage and words
// are worked out from its record, runs and pull request by @codecast/shared/changeLifecycle, as the web and the phone do.
import type { Command } from "commander";
import { changeRefOf, isPrivateLink, type ChangeNoteKind, type CodeChangeDetail, type CodeChangeRow, type CodeChangeRun, type Judged } from "@codecast/shared/contracts/codeChange";
import { changeLifecycle, nowElapsed, storedChangeFacts, type ChangeTone } from "@codecast/shared/changeLifecycle";
import { choiceOption, countOption } from "./argChecks.js";
import { c, fmt } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";
import { formatRelativeTime } from "./formatter.js";
import type { FlowDeps } from "./flowCommand.js";
import type { GroupDeps } from "./commandGroupTypes.js";
import { workspaceArgs } from "./resolveWorkspace.js";
import { stdinText } from "./sendBody.js";

type Deps = Pick<FlowDeps, "cliPost" | "callingSession" | "readWorkspace" | "realCwd">;
const NOTE_KINDS: ChangeNoteKind[] = ["note", "progress", "blocker", "review"];
const TONE: Record<ChangeTone, string> = { yellow: c.yellow, blue: c.blue, orange: c.yellow, red: c.red, green: c.green, muted: c.dim, dim: c.dim };

const ago = (at: number) => formatRelativeTime(new Date(at).toISOString());
const json = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const ok = (line: string) => console.log(`${c.green}ok${c.reset} ${line}`);

/** Run a verb; a refusal prints its own words and exits 1. */
const verb = <A extends unknown[]>(run: (...args: A) => Promise<void>) => async (...args: A): Promise<void> => {
  await run(...args).catch((err: unknown) => { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); process.exit(1); });
};

/** The change a person typed, as the server takes it. */
export function changeArg(ref: string): string {
  const id = changeRefOf(ref);
  if (id) return id;
  throw new Error(/^ct-\d+$/i.test(ref) ? `${ref} is a task. Its changes: cast change ls --task ${ref}` : `"${ref}" is not a change. Name one as chg-N (cast change ls)`);
}

/** Where a list row's change stands, from its record alone: how a live one is going is `cast change show`. */
export function rowState(row: CodeChangeRow): { word: string; at: number } {
  if (row.reverted_at) return { word: "reverted", at: row.reverted_at };
  if (row.landed_at) return { word: "landed", at: row.landed_at };
  if (row.closed_at) return { word: "dropped", at: row.closed_at };
  return row.started_at ? { word: "open", at: row.started_at } : { word: "not started", at: row.created_at };
}

const whereOf = (row: Pick<CodeChangeRow, "repository" | "branch" | "pr_number">): string =>
  [row.repository, row.pr_number ? `#${row.pr_number}` : row.branch].filter(Boolean).join(row.pr_number ? "" : " ");

export function formatChangeList(rows: ReadonlyArray<CodeChangeRow>): string {
  const word = Math.max(...rows.map((r) => rowState(r).word.length));
  const id = Math.max(...rows.map((r) => r.short_id.length));
  return rows.map((r) => {
    const s = rowState(r);
    const where = whereOf(r);
    return `${c.cyan}${r.short_id.padEnd(id)}${c.reset}  ${s.word.padEnd(word)}  ${r.title}\n${" ".repeat(id + 2)}${fmt.muted([ago(s.at), where].filter(Boolean).join(" · "))}`;
  }).join("\n");
}

const said = <T extends object>(link: Judged<T> | null, say: (row: T) => string, hidden: string): string | null => (!link ? null : isPrivateLink(link) ? hidden : say(link));
const sessionLine = (s: { short_id?: string; conversation_id: string; title: string | null }) => `${s.short_id ?? s.conversation_id}${s.title ? ` ${s.title}` : ""}`;

/** One change in full: what it is, where it stands, and what was said on it. */
export function formatChange(change: CodeChangeDetail, now = Date.now()): string {
  const life = changeLifecycle(storedChangeFacts(change, change));
  const out: string[] = [`${c.bold}${change.title}${c.reset}  ${c.cyan}${change.short_id}${c.reset}`];
  const row = (label: string, value: string | null | undefined | false) => { if (value) out.push(`  ${fmt.label(label.padEnd(8))} ${value}`); };
  const elapsed = nowElapsed(life.now, now);
  row("Now", `${TONE[life.now.tone]}${life.stages.find((s) => s.id === life.now.stage)?.label}: ${life.now.word}${c.reset}${[life.now.detail, elapsed].filter(Boolean).map((d) => fmt.muted(` · ${d}`)).join("")}`);
  row("Stages", life.stages.map((s) => `${s.label} ${fmt.muted(s.state === "you" ? "your turn" : s.state === "back" ? "sent back" : s.state)}`).join("  "));
  row("Task", said(change.task, (t) => `${t.short_id} ${t.title}`, "a private task"));
  row("Code", whereOf(change));
  row("Landed", change.landed_sha && `${change.landed_sha.slice(0, 10)}${change.landed_at ? fmt.muted(` ${ago(change.landed_at)}`) : ""}`);
  row("Writers", change.writers.map((w) => said(w, sessionLine, "a private session")).join(", ") || said(change.writer, sessionLine, "a private session"));
  row("Owner", change.owner);
  const card = change.decision;
  if (card) row("Asks", isPrivateLink(card) ? "a private decision" : `${card.short_id} ${card.question}`);
  if (change.summary) out.push("", ...change.summary.split("\n").map((l) => `  ${l}`));
  else if (!change.landed_at && !change.closed_at) out.push("", `  ${fmt.muted(`No summary yet: cast change edit ${change.short_id} --summary "<what it does and why>"`)}`);
  const runs = change.runs.filter((r): r is CodeChangeRun => !isPrivateLink(r));
  if (runs.length) {
    out.push("", `  ${fmt.label("Runs")}`);
    for (const r of runs.slice(0, 5)) out.push(`    ${r.status}${r.current_node_id ? ` at ${r.current_node_id}` : ""}${r.fail_reason ? `: ${r.fail_reason.split("\n")[0]}` : ""} ${fmt.muted(ago(r.created_at))}`);
    out.push(`    ${fmt.muted(`cast workflow show ${change.short_id} for the newest in full`)}`);
  }
  if (change.notes.length) {
    out.push("", `  ${fmt.label("Notes")}`);
    for (const n of change.notes) out.push(`    ${n.kind === "note" ? "" : `${n.kind}: `}${n.text.split("\n").join("\n      ")} ${fmt.muted([n.author, ago(n.created_at)].filter(Boolean).join(" · "))}`);
  }
  return out.join("\n");
}

/** `cast change drop`: the server stops its run; its pull request is closed here, as the person, unless they keep it. */
async function drop(deps: Deps, change: string, note: string | undefined, closes: boolean): Promise<void> {
  const r = await deps.cliPost("/cli/code-changes/drop", { change, ...(note ? { note } : {}) }, { throwOnError: true });
  if (!r.dropped) throw new Error(`${r.short_id} is already landed or closed, so nothing was dropped`);
  ok(`Dropped ${c.cyan}${r.short_id}${c.reset}`);
  const pr: { repository: string; number: number } | null = r.pull_request;
  if (!pr || !closes) return;
  const name = `${pr.repository}#${pr.number}`;
  await deps.cliPost("/cli/pr/close", { ...pr }, { throwOnError: true }).then(
    () => console.log(`   closed ${c.cyan}${name}${c.reset}`),
    (err: Error) => { throw new Error(`${r.short_id} is dropped, but its pull request ${name} is still open: ${err.message}. Close it: cast pr close ${name}`); },
  );
}

export function registerChangeCommand(program: Command, group: GroupDeps): void {
  const deps: Deps = group.flow;
  const post = (route: string, body: Record<string, any>) => deps.cliPost(`/cli/code-changes/${route}`, body, { throwOnError: true });
  const change = program.command("change").description(commandGroup("change").description).showHelpAfterError(true);

  change.command("ls").alias("list")
    .description("Changes, newest activity first")
    .option("--task <ct-N>", "Only the changes of one task")
    .option("--repo <owner/name>", "Only one repository's")
    .option("--mine", "Only the ones you own")
    .option("-a, --all", "Landed and closed ones too (default: open ones)")
    .option("--team <name|id|personal>", "Workspace to list (default: this session's or directory's)")
    .option("-n, --limit <n>", "Max results", countOption, 30)
    .option("--json", "Output as JSON (an array of change rows)")
    .action(verb(async (o: { task?: string; repo?: string; mine?: boolean; all?: boolean; team?: string; limit: number; json?: boolean }) => {
      const rows: CodeChangeRow[] = await post("list", {
        ...(o.task ? { task: o.task } : workspaceArgs(await deps.readWorkspace(o.team))),
        ...(o.repo ? { repository: o.repo } : {}), ...(o.mine ? { mine: true } : {}), ...(o.all || o.task ? {} : { open: true }), limit: o.limit,
      });
      if (o.json) return json(rows);
      console.log(rows.length ? formatChangeList(rows) : fmt.muted(o.all || o.task ? "No changes." : "No open changes. Landed and closed ones: cast change ls --all"));
    }));

  change.command("show <change>")
    .description("One change: where it stands, its summary, writers, runs and notes")
    .option("--json", "Output as JSON")
    .action(verb(async (ref: string, o: { json?: boolean }) => {
      const detail: CodeChangeDetail = await post("get", { change: changeArg(ref) });
      if (o.json) return json(detail);
      console.log(formatChange(detail));
    }));

  change.command("create <title>")
    .description("Name a change before its code ships; cast flow run --change chg-N ships it. Ordinary work needs none: cast flow run makes its own")
    .option("--summary <text>", stdinText("What it does and why, which a person reads first"))
    .option("--task <ct-N>", "The task it is for; it goes to that task's workspace")
    .option("--branch <name>", "The branch it is on")
    .option("--repo <owner/name>", "Its repository (default: this checkout's)")
    .option("--json", "Output as JSON")
    .action(verb(async (title: string, o: { summary?: string; task?: string; branch?: string; repo?: string; json?: boolean }) => {
      const cwd = deps.realCwd();
      const { readLocalGitContext } = await import("./prCommand.js");
      const repository = o.repo ?? readLocalGitContext(cwd).repository;
      const session = deps.callingSession();
      // The branch's own head, so a landing made outside any flow finds the change (CH9); another repository's is not here to read.
      const head = o.branch && !o.repo ? (await import("./flowChangeRecord.js")).branchHead(cwd, o.branch) : undefined;
      const made = await post("resolve", {
        source: "named", title, project_path: cwd, ...(repository ? { repository } : {}), ...(session ? { conversation_id: session } : {}),
        ...(o.summary ? { summary: o.summary } : {}), ...(o.task ? { task_id: o.task, task_named: true } : {}), ...(o.branch ? { branch: o.branch } : {}), ...(head ? { head_sha: head } : {}),
      });
      if (o.json) return json(made);
      ok(`Created ${c.cyan}${made.short_id}${c.reset}: ${title}`);
    }));

  change.command("link <change>")
    .description("Say which task a change is for; its branch and pull request come from its runs and GitHub")
    .option("--task <ct-N>", "The task it is for")
    .option("--no-task", "It is for no task")
    .action(verb(async (ref: string, o: { task?: string | boolean }) => {
      // Commander reads --no-task as task: false and leaves it true when neither was typed.
      const task = o.task === false ? null : typeof o.task === "string" ? o.task : undefined;
      if (task === undefined) throw new Error("Say what to link: --task or --no-task");
      const row: CodeChangeRow = await post("link", { change: changeArg(ref), task });
      ok(`${c.cyan}${row.short_id}${c.reset}: ${[task ? `for ${task}` : "for no task", whereOf(row)].filter(Boolean).join(" · ")}`);
    }));

  change.command("edit <change>")
    .description("Write its title or summary; nothing automatic replaces your words")
    .option("--title <text>", "What it is, in a line")
    .option("--summary <text>", stdinText("What it does and why, which a person reads first"))
    .action(verb(async (ref: string, o: { title?: string; summary?: string }) => {
      if (o.title === undefined && o.summary === undefined) throw new Error("Say what to change: --title or --summary");
      const row: CodeChangeRow = await post("update", { change: changeArg(ref), ...(o.title !== undefined ? { title: o.title } : {}), ...(o.summary !== undefined ? { summary: o.summary } : {}) });
      ok(`${c.cyan}${row.short_id}${c.reset}: ${row.title}`);
    }));

  change.command("drop <change>")
    .description("Give up a change that has not landed: stops its run and closes its pull request")
    .option("--note <text>", stdinText("Why"))
    .option("--keep-pr", "Leave its pull request open")
    .action(verb(async (ref: string, o: { note?: string; keepPr?: boolean }) => drop(deps, changeArg(ref), o.note, !o.keepPr)));

  change.command("note <change> <text>")
    .description("Say something on a change")
    .option("-t, --type <type>", `Kind: ${NOTE_KINDS.join(", ")}`, choiceOption(NOTE_KINDS), "note")
    .action(verb(async (ref: string, text: string, o: { type: ChangeNoteKind }) => {
      const session = deps.callingSession();
      const r = await post("note", { change: changeArg(ref), kind: o.type, text, ...(session ? { conversation_id: session } : {}) });
      ok(`Noted on ${c.cyan}${r.short_id}${c.reset}`);
    }));

  // Platform staff's, for every team at once, so help does not list it (CH15).
  change.command("switch <which> <state>", { hidden: true })
    .description("Platform staff: record changes (minting), or have Land refuse a head no review covers (enforce), on or off")
    .option("--repo <owner/name>", "Record changes in this repository alone (repeat it for more)", (r: string, all: string[] = []) => [...all, r])
    .action(verb(async (which: string, state: string, o: { repo?: string[] }) => {
      if (!["minting", "enforce"].includes(which) || !["on", "off"].includes(state)) throw new Error("Say which and how: cast change switch minting|enforce on|off");
      const r = await post("switch", { which, on: state === "on", ...(o.repo ? { repositories: o.repo } : {}) });
      ok(`${r.which} is ${r.on ? "on" : "off"}${r.repositories ? ` for ${r.repositories.join(", ")}` : ""}`);
    }));
}
