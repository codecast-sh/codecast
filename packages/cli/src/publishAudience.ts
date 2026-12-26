// `cast publish set <page> --team`: close a decision's page that is already out to the people a new one opens for, and
// the same for a list of pages on stdin (`set -`). `set - --public` opens a list again, which is how a run is undone:
// it takes that run's own --json and opens only the pages the run closed.
import { apiPost, type PublishDeps } from "./castApi.js";
import { fmt, icons } from "./colors.js";
import { readStdinBody } from "./sendBody.js";
import { parsePageTarget } from "./publishApps.js";

export const SET_AUDIENCE_NOTE =
  "--team closes a decision's page to you, its decision's team and whoever may read the decision; every version closes with it, and --public opens it again. " +
  "With - as the page it reads a list from stdin, one page per line, or the --json of an earlier run. Try --dry-run first and keep its --json: it holds how each page stood. " +
  "A page with a password or email gate, and one no decision was asked with, stays as it is. To undo a run: cast publish set - --public < run.json opens the pages it closed.";

/** How long the edge may still answer from a copy of a page that was open. */
const HELD_MS = 6 * 60_000;
const AT_ONCE = 4;

export type AudienceRow = {
  slug: string;
  result: string;
  title?: string;
  gate?: string;
  owner?: string;
  teams?: string[];
  decisions?: string[];
  views?: number;
  last_viewed_at?: number | null;
  error?: string;
};

const SAYS: Record<string, string> = {
  closed: "closed",
  would_close: "would close",
  opened: "opened",
  would_open: "would open",
  already_closed: "closed already",
  already_open: "open already",
  regulated: "stays: a regulated team's page",
  own_lock: "stays: has a lock of its own",
  no_decision: "stays: no decision was asked with it",
  not_found: "no page of yours",
  failed: "FAILED",
};

/** The pages a list on stdin names: slugs or page URLs, one a line, or an earlier run's --json. Opening takes only the
 *  pages that run closed, so a page that was closed before it stays closed. */
export function pagesFrom(text: string, audience: "team" | "public"): string[] {
  const body = text.trim();
  let names: string[];
  if (body.startsWith("{")) {
    const rows: AudienceRow[] = JSON.parse(body).pages;
    if (!Array.isArray(rows)) throw new Error("That JSON is not a run of cast publish set --team (it has no pages)");
    names = rows.filter((r) => audience === "team" || r.result === "closed").map((r) => r.slug);
  } else {
    names = body.split("\n").map((line) => line.trim()).filter(Boolean);
  }
  return [...new Set(names.map((name) => parsePageTarget(name)?.slug ?? name))];
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

function line(r: AudienceRow): string {
  const bits = [
    r.title ? r.title.slice(0, 60) : "",
    /close/.test(r.result) && r.teams ? `team: ${r.teams.join(", ") || "none, only you and whoever may read the decision"}` : "",
    r.last_viewed_at ? `last opened ${day(r.last_viewed_at)}` : "",
    r.error ?? "",
  ].filter(Boolean);
  return `  ${r.slug}  ${SAYS[r.result] ?? r.result}  ${fmt.muted(bits.join(" · "))}`;
}

export async function runSetAudience(
  deps: PublishDeps,
  target: string,
  slugOf: (target: string) => Promise<string>,
  options: { team?: boolean; public?: boolean; dryRun?: boolean; json?: boolean },
): Promise<void> {
  const stop = (message: string): never => {
    console.error(fmt.error(message));
    process.exit(1);
  };
  if (options.team && options.public) stop("Pass --team or --public, not both.");
  const audience = options.team ? "team" : "public";
  let slugs: string[] = [];
  try {
    slugs = target === "-" ? pagesFrom(readStdinBody(), audience) : [await slugOf(target)];
  } catch (err) {
    stop(err instanceof Error ? err.message : String(err));
  }
  if (!slugs.length) stop("No pages to change.");

  const rows: AudienceRow[] = new Array(slugs.length);
  let next = 0;
  const work = async () => {
    for (let i = next++; i < slugs.length; i = next++) {
      try {
        rows[i] = await apiPost(deps, "/cli/artifacts/audience", { slug: slugs[i], audience, ...(options.dryRun ? { dry_run: true } : {}) }, { exitOnError: false });
      } catch (err) {
        rows[i] = { slug: slugs[i], result: "failed", error: err instanceof Error ? err.message : String(err) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, slugs.length) }, work));

  if (options.json) console.log(JSON.stringify({ audience, dry_run: !!options.dryRun, at: Date.now(), pages: rows }, null, 2));
  else {
    for (const r of rows) console.log(line(r));
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.result, (counts.get(r.result) ?? 0) + 1);
    if (rows.length > 1) console.log(`${icons.check} ${[...counts].map(([k, n]) => `${n} ${SAYS[k] ?? k}`).join(" · ")}`);
    if (options.dryRun) console.log(fmt.muted("  Dry run: nothing was changed."));
  }
  const warm = rows.filter((r) => r.result === "closed" && r.last_viewed_at && Date.now() - r.last_viewed_at < HELD_MS);
  if (warm.length) console.error(fmt.muted(`  Opened in the last 6 minutes, so a copy may answer for up to 6 more: ${warm.map((r) => r.slug).join(", ")}`));
  if (rows.some((r) => r.result === "failed" || r.result === "not_found")) process.exitCode = 1;
}
