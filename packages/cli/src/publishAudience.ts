// `cast publish set <page> --team`: close a decision's page that is already out to the people a new one opens for, and
// the same for a list of pages on stdin (`set -`). `set - --public` opens a list again, which is how a run is undone:
// it takes that run's own --json and opens only the pages the run closed.
import { apiPost, type PublishDeps } from "./castApi.js";
import { fmt } from "./colors.js";
import { readStdinBody } from "./sendBody.js";
import { parsePageTarget } from "./publishApps.js";

export const SET_AUDIENCE_NOTE =
  "--team closes a decision's page to you, its decision's team and whoever may read the decision; every version closes with it, and --public opens it again. " +
  "With - as the page it reads a list from stdin: one page per line, or the --json of an earlier run, which is a line per page, written as each is done. " +
  "A list leaves open a page another readable decision shows too. While its page checks are being prepared, nothing closes; retry the list later. If the list cannot be checked safely, nothing closes; close pages one by one by name. A decision filed during closing can leave later pages unchanged; each row says what closed. " +
  "Run --dry-run first. A page with a password or email gate, and one no decision was asked with, stays as it is. " +
  "To undo a run: cast publish set - --public < run.json opens the pages it closed. If the run was cut off, give it the --json of the dry run before it: that opens every page the run would have closed, also one somebody closed by hand in between.";

const LIST_NOT_CLOSED = "This page was not closed. Close pages one by one by name.";
const INDEX_PREPARING = "Page checks are being prepared. Nothing was closed. Retry this list later.";
const AT_ONCE = 4;
/** Pages one call to the look takes (SHOWN_PAGES in convex lib/pagesShown). */
const LOOK_PAGES = 1000;
/** Calls one look may make, a hundred decisions each: far past any account's, so a server that never ends the look can't hold the run. */
const LOOK_CALLS = 5000;

export type AudienceRow = {
  slug: string;
  result: string;
  title?: string;
  gate?: string;
  owner?: string;
  teams?: string[];
  decisions?: string[];
  /** Decisions older than the newest twenty, which a page keeps no more than. */
  older_decisions?: number;
  /** Earlier sessions that published the page and could not be found, so their decisions were not looked at. */
  sessions_not_found?: number;
  views?: number;
  last_viewed_at?: number | null;
  error?: string;
  note?: string;
};

const SAYS: Record<string, string> = {
  closed: "closed",
  would_close: "would close",
  opened: "opened",
  would_open: "would open",
  already_closed: "closed already",
  already_open: "open already",
  regulated: "stays: a regulated team's page",
  regulated_later: "stays: its team's data is regulated now, so any change here shuts it to that team for good",
  own_lock: "stays: has a lock of its own",
  no_decision: "stays: found no decision asked with it",
  shown_elsewhere: "stays: another decision shows it too, and its readers would lose it",
  not_known: "not closed; close pages one by one by name",
  index_preparing: "not closed; retry this list later",
  not_found: "no page of yours",
  failed: "FAILED",
};

/** The pages a list on stdin names: slugs or page URLs, one a line, or an earlier run's --json. To open, only the ones that
 *  run closed, or its dry run would have, which was open then. `unsure` are pages whose answer never came back, so
 *  nobody can say from this list whether the run closed them. */
export function pagesFrom(text: string, audience: "team" | "public"): { slugs: string[]; unsure: string[] } {
  const slugs = new Set<string>();
  const unsure = new Set<string>();
  for (const raw of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (!raw.startsWith("{")) {
      slugs.add(parsePageTarget(raw)?.slug ?? raw);
      continue;
    }
    const row: AudienceRow = JSON.parse(raw);
    if (!row.slug || !row.result) throw new Error("That JSON is not a run of cast publish set --team");
    if (audience === "team" || row.result === "closed" || row.result === "would_close") slugs.add(row.slug);
    else if (row.result === "failed") unsure.add(row.slug);
  }
  return { slugs: [...slugs], unsure: [...unsure].filter((s) => !slugs.has(s)) };
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

function line(r: AudienceRow): string {
  const bits = [
    r.title ? r.title.slice(0, 60) : "",
    /close/.test(r.result) && r.teams ? `team: ${r.teams.join(", ") || "none, only you and whoever may read the decision"}` : "",
    r.older_decisions ? `left out: ${r.older_decisions} decision${r.older_decisions === 1 ? "" : "s"} before the newest ${r.decisions?.length}` : "",
    r.sessions_not_found ? `not looked at: ${r.sessions_not_found} earlier session${r.sessions_not_found === 1 ? "" : "s"} that published it` : "",
    r.last_viewed_at ? `last opened ${day(r.last_viewed_at)}` : "",
    r.error ?? r.note ?? "",
  ].filter(Boolean);
  return `  ${r.slug}  ${SAYS[r.result] ?? r.result}  ${fmt.muted(bits.join(" · "))}`;
}

/** Which of the pages another decision shows as well. `failed` says why the look did not get to its end: then a page not
 *  in `shown` is one nothing is known about, never one that is clear. */
async function lookElsewhere(deps: PublishDeps, slugs: string[]): Promise<{ shown: Set<string>; failed?: string; preparing?: boolean }> {
  const shown = new Set<string>();
  try {
    for (let i = 0; i < slugs.length; i += LOOK_PAGES) {
      let next: string | undefined;
      for (let calls = 1; ; calls++) {
        const got = await apiPost(deps, "/cli/artifacts/shown", { slugs: slugs.slice(i, i + LOOK_PAGES), ...(next ? { next } : {}) }, { read: true, exitOnError: false });
        if (!Array.isArray(got?.shown) || (got.next !== null && typeof got.next !== "string")) throw new Error("The server's answer does not say whether it was the last.");
        if (got.preparing) return { shown: new Set(), failed: INDEX_PREPARING, preparing: true };
        if (got.not_known) throw new Error(LIST_NOT_CLOSED);
        for (const slug of got.shown) shown.add(slug);
        if (got.next === null) break;
        if (got.next === next || calls >= LOOK_CALLS) throw new Error("The look through the decisions did not come to an end.");
        next = got.next;
      }
    }
    return { shown };
  } catch (err) {
    return { shown, failed: err instanceof Error ? err.message : String(err) };
  }
}

function stop(message: string): never {
  console.error(fmt.error(message));
  process.exit(1);
}

/** Whether this call changes who a page opens for. `isSet`: it is `cast publish set`. Anywhere else --team and --dry-run
 *  would be dropped without a word, and a dry run would be the real thing, so there they stop the call. */
export function setsAudience(isSet: boolean, page: string | undefined, options: { team?: boolean; public?: boolean; dryRun?: boolean }): boolean {
  const setting = isSet && (!!options.team || (!!options.public && page === "-"));
  if ((options.team || options.dryRun) && !setting) stop("--team and --dry-run go with: cast publish set <page> --team [--dry-run]. Nothing was changed.");
  return setting;
}

/** Such a call names one page, or a list on stdin, and changes nothing else. */
export function refuseOtherChanges(pages: string[], options: object): void {
  if (pages.length > 1) stop("One page at a time, or a list on stdin: cast publish set - --team. Nothing was changed.");
  const o = options as Record<string, unknown>;
  const others = ["title", "password", "passwordStdin", "emailGate", "expires", "editMode", "session", "comments", "new", "task", "plan"];
  if (others.some((k) => o[k] !== undefined)) stop(`${o.team ? "--team" : "set - --public"} changes who a page opens for and nothing else. Set the other flags in a call of their own. Nothing was changed.`);
}

export async function runSetAudience(
  deps: PublishDeps,
  target: string,
  slugOf: (target: string) => Promise<string>,
  options: { team?: boolean; public?: boolean; dryRun?: boolean; json?: boolean },
): Promise<void> {
  if (options.team && options.public) stop("Pass --team or --public, not both.");
  const audience = options.team ? "team" : "public";
  let slugs: string[] = [];
  let unsure: string[] = [];
  try {
    if (target === "-") ({ slugs, unsure } = pagesFrom(readStdinBody(), audience));
    else slugs = [await slugOf(target)];
  } catch (err) {
    stop(err instanceof Error ? err.message : String(err));
  }
  if (unsure.length) {
    console.error(fmt.error(`Not opened, because that run never learned whether it closed them: ${unsure.join(", ")}. The --json of its dry run says which were open before.`));
    process.exitCode = 1;
  }
  if (!slugs.length) stop("No pages to change.");

  // Closing a list: looked up at the start of this very run, so a decision asked since its dry run counts.
  const look = audience === "team" && target === "-" ? await lookElsewhere(deps, slugs) : null;
  const heldBy = (slug: string) => (!look ? null : look.failed ? "not_known" : look.shown.has(slug) ? "shown_elsewhere" : null);

  // Already-held shared pages use a read-only description; no write will be attempted for them.
  // Preflight every page before any write. A late filing is checked again inside the closing mutation.
  const preflight = new Map<string, AudienceRow>();
  if (look && !look.failed) {
    let next = 0;
    const check = async () => {
      for (let i = next++; i < slugs.length; i = next++) {
        try {
          const row = await apiPost(deps, "/cli/artifacts/audience", { slug: slugs[i], audience, dry_run: true, ...(look.shown.has(slugs[i]) ? {} : { from_list: true }) }, { exitOnError: false });
          if (!row?.result || ["not_known", "failed"].includes(row.result)) look.failed = LIST_NOT_CLOSED;
          else preflight.set(slugs[i], row);
        } catch { look.failed = LIST_NOT_CLOSED; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, slugs.length) }, check));
  }

  // Each row is written as its page is done: a run that is cut off has said what it changed.
  const counts = new Map<string, number>();
  const shut: string[] = [];
  const uncertain = new Set<string>();
  const say = (row: AudienceRow, uncertainWrite = false) => {
    // Only this run's confirmed or uncertain writes need recovery advice. Existing gates stay as they were.
    if (row.result === "closed" || (row.result === "failed" && uncertainWrite)) shut.push(row.slug);
    if (row.result === "failed" && uncertainWrite) uncertain.add(row.slug);
    counts.set(row.result, (counts.get(row.result) ?? 0) + 1);
    console.log(options.json ? JSON.stringify(row) : line(row));
  };
  let next = 0;
  const work = async () => {
    for (let i = next++; i < slugs.length; i = next++) {
      const slug = slugs[i];
      const held = heldBy(slug);
      let row: AudienceRow | null = null;
      let why = "The server's answer was empty.";
      let uncertainWrite = false;
      try {
        const ask = (dry: boolean) => apiPost(deps, "/cli/artifacts/audience", { slug, audience, ...(look ? { from_list: true } : {}), ...(dry ? { dry_run: true } : {}) }, { exitOnError: false });
        if (held === "not_known") row = look?.preparing ? { slug, result: "index_preparing", note: INDEX_PREPARING } : { slug, result: "not_known", note: LIST_NOT_CLOSED };
        else {
          if (look) row = preflight.get(slug) ?? null;
          else { uncertainWrite = !options.dryRun; row = await ask(!!options.dryRun); }
          if (look && row?.result === "would_close") {
            if (held) row.result = held;
            else if (!options.dryRun) { row = null; uncertainWrite = true; row = await ask(false); }
          }
        }
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
      }
      // No row back, however that came about: the page was asked for, so it is never left out of the record.
      say(row?.result ? row : { slug, result: "failed", error: !uncertainWrite ? why : `${why} It may or may not have been changed; look with --dry-run.` }, uncertainWrite);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, slugs.length) }, work));

  // A decision asked while the pages closed was too late for the first look.
  const since = look && !options.dryRun && shut.length ? await lookElsewhere(deps, shut) : null;

  // Beside the rows, never among them: --json on stdout stays one row a line.
  const aside = (text: string) => console.error(fmt.muted(`  ${text}`));
  if (slugs.length > 1 && !look?.failed && !counts.get("not_known")) aside([...counts].map(([k, n]) => `${n} ${SAYS[k] ?? k}`).join(" · "));
  if (options.dryRun) aside("Dry run: nothing was changed.");
  if (look?.failed) console.error(fmt.error(look.preparing ? INDEX_PREPARING : "Nothing was closed. Close pages one by one by name."));
  if (look && !look.failed) aside("Looked through decisions you may read, including those addressed to you. Other references cannot be established from here.");
  else if (!look && audience === "team") aside("Not looked for: a decision of another session that shows the page beside one of its answers. A page closed here doesn't open for that decision's team or the people it asks, and a page that has no other decision stays open.");
  if (since?.shown.size) {
    console.error(fmt.error(`${[...since.shown].some((slug) => uncertain.has(slug)) ? "Closed or possibly closed" : "Closed"}, but another decision shows ${since.shown.size === 1 ? "this page" : `these ${since.shown.size} pages`} too, and its readers may no longer get in. To open one again, for anyone with its link:`));
    for (const slug of [...since.shown].sort()) console.error(`  cast publish set ${slug} --public`);
  }
  if (since?.failed) console.error(fmt.error(since.preparing ? "Page checks are being prepared. Each row says what was closed. Retry this list later." : "Could not finish checking the list. Each row says what was closed. Close remaining pages one by one by name."));
  if (counts.get("closed")) aside("Copies kept on the way to a reader can take up to 6 minutes to go.");
  if (look?.failed || since?.failed || since?.shown.size || counts.get("failed") || counts.get("not_known") || counts.get("not_found")) process.exitCode = 1;
}
