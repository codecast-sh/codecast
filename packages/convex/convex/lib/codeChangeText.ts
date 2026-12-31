// What a code change is called (docs/architecture/changes.md CH6): the title and summary the strongest source gives. Pure.
import { CHANGE_TEXT_SOURCES, type ChangeTextSource } from "@codecast/shared/contracts/codeChange";

export type ChangeWords = { title?: string; title_source?: ChangeTextSource; summary?: string; summary_source?: ChangeTextSource };

const TITLE_MAX = 200;
const SUMMARY_MAX = 4000;
const strength = (s: ChangeTextSource | undefined) => (s ? CHANGE_TEXT_SOURCES.length - CHANGE_TEXT_SOURCES.indexOf(s) : 0);
const oneLine = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX).trim();

/**
 * The words `said` changes on a change that has `had`. A stronger source replaces a weaker one and an equal one its own;
 * nothing automatic replaces what a person wrote, a summary they took away included.
 */
export function strongerWords(had: ChangeWords, said: { title?: string | null; summary?: string | null; source: ChangeTextSource }): ChangeWords {
  const out: ChangeWords = {};
  const title = oneLine(said.title);
  const summary = (said.summary ?? "").trim().slice(0, SUMMARY_MAX).trim();
  if (title && title !== had.title && strength(said.source) >= strength(had.title_source)) Object.assign(out, { title, title_source: said.source });
  if (summary && summary !== had.summary && strength(said.source) >= strength(had.summary_source)) Object.assign(out, { summary, summary_source: said.source });
  if (said.source === "person" && said.summary != null && !summary && had.summary) Object.assign(out, { summary: undefined, summary_source: said.source });
  return out;
}

/** A new change's words, taken once (rule 16): the first title and the first summary among what its readers may read, strongest first. */
export function firstWords(said: ReadonlyArray<{ source: ChangeTextSource; title?: string | null; summary?: string | null }>): ChangeWords {
  let words: ChangeWords = {};
  for (const one of said) words = { ...words, ...(words.title ? {} : strongerWords({}, { ...one, summary: null })), ...(words.summary ? {} : strongerWords({}, { ...one, title: null })) };
  return words;
}

/** A pull request's first paragraph of prose, for a summary. */
export function firstParagraph(body: string | null | undefined): string | null {
  const paragraphs = (body ?? "").replace(/<!--[\s\S]*?-->/g, "").split(/\n\s*\n/).map((p) => p.trim());
  return paragraphs.find((p) => p && !/^(#|---|```|!\[|<)/.test(p)) ?? null;
}

const baseName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

/** `Edits to <file> and N more`, or `N changes from <folder>` for a shared checkout's pass. `count` when `paths` was cut. */
export function filesTitle(paths: ReadonlyArray<string>, folder?: string | null, count = paths.length): string | null {
  if (!paths.length) return null;
  if (folder) return `${count} change${count === 1 ? "" : "s"} from ${baseName(folder)}`;
  return `Edits to ${baseName(paths[0]!)}${count > 1 ? ` and ${count - 1} more` : ""}`;
}
