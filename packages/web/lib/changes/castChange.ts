// What a `cast change` command names and what it wrote (packages/cli/src/changeCommand.ts), read off the command and what
// it printed. The CLI takes its options anywhere, so the words are read once, options with their values first, and what is
// left is the change and the text. A value the shell worked out is a recipe, never the text that arrived. Pure.
import { changeRefOf } from "@codecast/shared/contracts/codeChange";
import { extractSendBody, tokenizeShellArgs } from "../../components/shellWords";

export type CastChange = {
  /** The changes it is about, in the order named: the one it was given, or the one it made. */
  changes: string[];
  /** The task it links to, or lists the changes of. */
  task: string | null;
  /** `--no-task`: it took the change off its task. */
  untasked: boolean;
  /** The branch, pull request and repository it named. */
  branch: string | null;
  pr: number | null;
  repository: string | null;
  /** The title it was given, until the change it made is known. */
  title: string | null;
  /** The prose it wrote: a note, a summary, why a change was dropped. */
  wrote: Array<{ text: string; label?: string }>;
  /** How many changes a list printed; null for any other verb. */
  listed: number | null;
};

const LONG: Record<string, string> = { "-t": "--type", "-n": "--limit", "-a": "--all" };
/** Options that stand alone; every other takes the word after it. */
const SWITCHES = new Set(["--no-task", "--json", "--mine", "--all"]);

type Words = { options: Map<string, string | null>; rest: Array<string | null> };

function wordsOf(args: string): Words {
  const options = new Map<string, string | null>();
  const rest: Array<string | null> = [];
  const words = tokenizeShellArgs(args);
  // `-` is what was piped in: a heredoc is in the command, anything else is not.
  const piped = () => {
    const at = /(?:^|\s)-(?=\s)/.exec(args);
    const body = at && extractSendBody(args.slice(at.index).trimStart());
    return body && body.kind === "heredoc" ? body.body : null;
  };
  const said = (w: (typeof words)[number] | undefined) => (!w || w.dynamic ? null : w.value === "-" ? piped() : w.value);
  let ended = false;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!ended && w.value === "--" && !w.quoted) { ended = true; continue; }
    const flag = ended ? null : /^(--[a-z][a-z-]*)(?:=([\s\S]*))?$/i.exec(w.value) ?? /^(-[a-z])([\s\S]+)?$/i.exec(w.value);
    if (!flag) { rest.push(said(w)); continue; }
    const name = LONG[flag[1]] ?? flag[1];
    if (SWITCHES.has(name)) options.set(name, "");
    else if (flag[2] !== undefined) options.set(name, w.dynamic ? null : flag[2]);
    else options.set(name, said(words[++i]));
  }
  return { options, rest };
}

const taskOf = (ref: string | null | undefined) => (ref && /^ct-[a-z0-9]+$/i.test(ref) ? ref.toLowerCase() : null);

export function readCastChange(subcommand: string, args: string, output = "", failed = false): CastChange {
  const { options, rest } = wordsOf(args);
  const opt = (name: string) => options.get(name)?.trim() || null;
  const pr = Number(opt("--pr")?.replace(/^#/, ""));
  const wrote: CastChange["wrote"] = [];
  const write = (text: string | null | undefined, label?: string) => { if (text?.trim()) wrote.push({ text: text.trim(), ...(label ? { label } : {}) }); };
  const said: CastChange = {
    changes: [], task: taskOf(opt("--task")), untasked: options.has("--no-task"), branch: opt("--branch"), pr: Number.isInteger(pr) && pr > 0 ? pr : null, repository: opt("--repo"),
    title: null, wrote, listed: null,
  };
  const listing = subcommand === "ls" || subcommand === "list";
  if (subcommand === "create") {
    write(opt("--summary"));
    const made = failed ? null : changeRefOf(/(?:\bCreated\s+|"short_id":\s*")(chg-\d+)\b/i.exec(output)?.[1]);
    return { ...said, changes: made ? [made] : [], title: rest[0] ?? null };
  }
  // Each change starts a line with its id; the line under it says where its code is.
  if (listing) return { ...said, listed: failed || !output.trim() ? null : output.split("\n").filter((l) => /^\s*(?:"short_id":\s*")?chg-\d+\b/.test(l)).length };
  if (subcommand === "note") {
    const kind = opt("--type");
    write(rest[1], kind && kind !== "note" ? kind : undefined);
  }
  if (subcommand === "drop") write(opt("--note"));
  if (subcommand === "edit") {
    write(opt("--title"), "title");
    write(opt("--summary"));
  }
  const named = changeRefOf(rest[0]);
  return { ...said, changes: named ? [named] : [], title: named ? null : rest[0] ?? null };
}
