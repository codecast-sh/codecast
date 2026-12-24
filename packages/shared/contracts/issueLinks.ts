// How an issue in a tracker is named by its address, in one place.
//
// Web draws a recognised address as the tracker's link (its logo, the issue's
// name) and the phone does the same natively, so both ask this one function.
// It is pure string work: no fetch, no lookup, nothing from the server.
//
// A host is matched exactly. A self-hosted Jira, Kaneo or Basecamp on a host
// of its own cannot be told from any other site, so it is not recognised and
// stays the plain link it was. (Kaneo never has a known host at all: its base
// address is a secret the server does not hand to a client, so a synced
// Kaneo task carries no address either.) Anything that is not exactly one of
// the forms below is null.

export type IssueLinkProvider = "github" | "linear" | "jira" | "basecamp";

export interface IssueLinkRef {
  provider: IssueLinkProvider;
  /** What the link reads: `owner/repo#12`, `ENG-42`, `PROJ-7`, or a plain word for a Basecamp to-do or card. */
  label: string;
  /** The address as written, with its query and fragment: a comment anchor still opens the exact place. */
  url: string;
}

/** A Basecamp id says nothing to a person, so its link says what the thing is. */
export const BASECAMP_TODO_LABEL = "To-do";
export const BASECAMP_CARD_LABEL = "Card";

const NAME = /^[A-Za-z0-9._-]+$/;
const NUMBER = /^[1-9]\d{0,9}$/;
const LINEAR_KEY = /^[A-Za-z][A-Za-z0-9]{0,9}-[1-9]\d{0,9}$/;
const JIRA_KEY = /^[A-Za-z][A-Za-z0-9_]{1,19}-[1-9]\d{0,9}$/;
const JIRA_PRODUCTS = new Set(["software", "core", "servicedesk"]);
const SLUG = /^[A-Za-z0-9_-]+$/;
const JIRA_SITE = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;

/** The segments of a path (an https path always opens with a slash), one trailing slash dropped. Each is then matched against a plain-character pattern, so nothing percent-encoded ever reaches a label. */
const segments = (pathname: string): string[] => pathname.slice(1).replace(/\/$/, "").split("/");

function github(segs: string[]): string | null {
  const [owner, repo, kind, n] = segs;
  if (segs.length !== 4 || kind !== "issues") return null;
  if (!NAME.test(owner) || !NAME.test(repo) || !NUMBER.test(n)) return null;
  return `${owner}/${repo}#${n}`;
}

function linear(segs: string[]): string | null {
  const [workspace, kind, key, slug] = segs;
  if (segs.length < 3 || segs.length > 4 || kind !== "issue") return null;
  if (!SLUG.test(workspace) || !LINEAR_KEY.test(key)) return null;
  if (slug !== undefined && !SLUG.test(slug)) return null;
  return key.toUpperCase();
}

function jira(segs: string[], search: URLSearchParams): string | null {
  // https://<site>.atlassian.net/browse/PROJ-7
  if (segs.length === 2 && segs[0] === "browse") return JIRA_KEY.test(segs[1]) ? segs[1].toUpperCase() : null;
  // The board and backlog open an issue in a side panel: .../jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-7
  if (segs[0] === "jira" && segs.every((s) => SLUG.test(s))) {
    return jiraProjectIssue(segs) ?? jiraSelectedIssue(search);
  }
  return null;
}

function jiraSelectedIssue(search: URLSearchParams): string | null {
  const key = search.get("selectedIssue");
  return key && JIRA_KEY.test(key) ? key.toUpperCase() : null;
}

// The issue's own page under its project:
//   /jira/software/projects/PROJ/issues/PROJ-7 (also /jira/software/c/projects/..., /jira/core/projects/...)
//   /jira/servicedesk/projects/SD/queues/custom/1/SD-12
// The last segment is read only when it is a key of the project in the path, so a
// path that merely ends in some other key is not taken for that issue.
function jiraProjectIssue(segs: string[]): string | null {
  if (!JIRA_PRODUCTS.has(segs[1])) return null;
  const at = segs[2] === "c" ? 3 : 2;
  if (segs[at] !== "projects") return null;
  const kind = segs[at + 2];
  const last = segs[segs.length - 1];
  const sized = kind === "issues" ? segs.length === at + 4 : kind === "queues" && segs.length >= at + 4 && segs.length <= at + 6;
  if (!sized || !JIRA_KEY.test(last)) return null;
  return last.slice(0, last.lastIndexOf("-")).toUpperCase() === segs[at + 1].toUpperCase() ? last.toUpperCase() : null;
}

function basecamp(segs: string[]): string | null {
  // /<account>/buckets/<n>/todos/<n> and /<account>/buckets/<n>/card_tables/cards/<n>
  if (segs[1] !== "buckets" || !NUMBER.test(segs[0]) || !NUMBER.test(segs[2])) return null;
  if (segs.length === 5 && segs[3] === "todos" && NUMBER.test(segs[4])) return BASECAMP_TODO_LABEL;
  if (segs.length === 6 && segs[3] === "card_tables" && segs[4] === "cards" && NUMBER.test(segs[5])) return BASECAMP_CARD_LABEL;
  return null;
}

/**
 * The issue an address names, or null when it names none we know. https only,
 * the host exactly (no lookalike such as `github.com.evil.example`, no
 * userinfo, no port), and only plain characters in the path.
 */
export function parseIssueLink(raw: string | null | undefined): IssueLinkRef | null {
  if (!raw || typeof raw !== "string") return null;
  const text = raw.trim();
  if (!/^https:\/\//i.test(text)) return null;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  // Userinfo and a port are read off the text as written: `https://host:443` parses to no port at all.
  const authority = text.slice(8).split(/[/?#]/, 1)[0];
  if (authority.includes("@") || authority.includes(":")) return null;
  const segs = segments(u.pathname);
  const host = u.hostname;
  let provider: IssueLinkProvider | null = null;
  let label: string | null = null;
  if (host === "github.com" || host === "www.github.com") (provider = "github"), (label = github(segs));
  else if (host === "linear.app") (provider = "linear"), (label = linear(segs));
  else if (JIRA_SITE.test(host)) (provider = "jira"), (label = jira(segs, u.searchParams));
  else if (host === "3.basecamp.com") (provider = "basecamp"), (label = basecamp(segs));
  return provider && label ? { provider, label, url: u.href } : null;
}
