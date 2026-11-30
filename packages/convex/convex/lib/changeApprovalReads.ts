// What codecast's approval status reads from GitHub for one change (changeApprovals.ts holds the rule and its
// header): the pull request's or landing commit's files, main's judges, owners and engineers files beside the
// judges file, the judged paths and both diff keys against the merge base, and the commits' Requested-by and
// revert lines.
import { fetchPRFiles, PR_FILES_CAP, type PRPath } from "../githubApi";
import { MECHANISM_FILE } from "./automaticReview";
import { GITHUB, encodePath, rest } from "./githubRest";
import { diffKey, isJudged, judgedPaths, keyChanged, keyEntriesFor, ownerOf, parseJudges, parseOwners, pathDiffsOf, pathsOf, requestedBy, revertedShas, type GitHubFile } from "./judgedDiff";

/** The newest status GitHub shows on a commit under one context (its list is newest first), or undefined. */
export async function shownStatus(repository: string, sha: string, context: string, token: string): Promise<{ state?: string; description?: string } | undefined> {
  const statuses = await rest(`${GITHUB}/repos/${repository}/commits/${sha}/statuses?per_page=100`, token);
  return (Array.isArray(statuses.json) ? statuses.json : []).find((s: any) => s?.context === context);
}

const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Modes (from each parent tree's entries) and texts (a renamed file's two sides), by GraphQL "sha:path"
 * expressions, a hundred to a call. A mode reads as git prints it ("100644"); a binary or cut text reads null.
 */
async function readObjects(repository: string, token: string, wants: Array<{ sha: string; path: string; text: boolean }>): Promise<{ mode: (sha: string, path: string) => string | null; text: (sha: string, path: string) => string | null }> {
  const [owner, name] = repository.split("/");
  const trees = new Map<string, Map<string, string>>();
  const texts = new Map<string, string | null>();
  const asks = [
    ...[...new Set(wants.map((w) => `${w.sha}:${dirOf(w.path)}`))].map((e) => ({ e, kind: "tree" as const })),
    ...[...new Set(wants.filter((w) => w.text).map((w) => `${w.sha}:${w.path}`))].map((e) => ({ e, kind: "blob" as const })),
  ];
  for (let i = 0; i < asks.length; i += 100) {
    const chunk = asks.slice(i, i + 100);
    const vars = chunk.map((_, j) => `$e${j}: String!`).join(", ");
    const fields = chunk.map((_, j) => `o${j}: object(expression: $e${j}) { ... on Tree { entries { name mode } } ... on Blob { text isBinary isTruncated } }`).join("\n");
    const variables: Record<string, string> = { owner, name };
    chunk.forEach((a, j) => { variables[`e${j}`] = a.e; });
    const r = await rest(`${GITHUB}/graphql`, token, { method: "POST", body: { query: `query($owner: String!, $name: String!, ${vars}) { repository(owner: $owner, name: $name) { ${fields} } }`, variables } });
    if (r.json?.errors?.length) throw new Error(`GitHub GraphQL: ${r.json.errors[0]?.message ?? "error"}`);
    const repo = r.json?.data?.repository ?? {};
    chunk.forEach((a, j) => {
      const o = repo[`o${j}`];
      if (a.kind === "tree") trees.set(a.e, new Map((o?.entries ?? []).map((x: any) => [String(x.name), Number(x.mode).toString(8)])));
      else texts.set(a.e, o && !o.isBinary && !o.isTruncated && typeof o.text === "string" ? o.text : null);
    });
  }
  return {
    mode: (sha, path) => trees.get(`${sha}:${dirOf(path)}`)?.get(baseOf(path)) ?? null,
    text: (sha, path) => texts.get(`${sha}:${path}`) ?? null,
  };
}

/** GitHub's entries completed with what the rebuild needs from each side, for the paths `keep` selects. */
async function withSides(repository: string, token: string, files: PRPath[], base: string, head: string, keep: (p: string) => boolean): Promise<GitHubFile[]> {
  const chosen = files.filter((f) => pathsOf(f).some(keep));
  const wants = chosen.flatMap((f) => {
    const old = f.previous_filename ?? f.filename;
    const renamed = f.status === "renamed" && !!f.previous_filename;
    return [
      ...(f.status === "added" ? [] : [{ sha: base, path: old, text: renamed }]),
      ...(f.status === "removed" ? [] : [{ sha: head, path: f.filename, text: renamed }]),
    ];
  });
  const read = wants.length ? await readObjects(repository, token, wants) : null;
  return chosen.map((f) => {
    const old = f.previous_filename ?? f.filename;
    const renamed = f.status === "renamed" && !!f.previous_filename;
    return {
      ...f,
      base_mode: f.status === "added" ? null : read!.mode(base, old),
      head_mode: f.status === "removed" ? null : read!.mode(head, f.filename),
      ...(renamed ? { base_text: read!.text(base, old), head_text: read!.text(head, f.filename) } : {}),
    };
  });
}

/**
 * The key of the pull request's whole diff against its merge base (patch-id --verbatim, as the judged diff's): what a
 * card that read the change whole approves, so a pure rebase carries it and any code change asks again. When a file's
 * diff cannot be rebuilt (binary, too large, unreadable), undefined: settle then keys it to the head, so every push
 * asks again.
 */
export async function wholeKey(repository: string, token: string, paths: PRPath[], base: string, head: string): Promise<string | undefined> {
  try {
    const all = pathDiffsOf(await withSides(repository, token, paths, base, head, () => true), () => true);
    return "unreadable" in all ? undefined : await diffKey(all.diffs);
  } catch {
    return undefined;
  }
}

async function prMessages(repository: string, token: string, prNumber: number): Promise<string[]> {
  const commits: any[] = [];
  for (let page = 1; page <= 3; page++) {
    const r = await rest(`${GITHUB}/repos/${repository}/pulls/${prNumber}/commits?per_page=100&page=${page}`, token);
    const batch: any[] = r.json ?? [];
    commits.push(...batch);
    if (batch.length < 100) break;
  }
  return commits.map((c) => String(c.commit?.message ?? ""));
}

/** Who a card may go to, as GitHub and main's files beside the judges file name them. */
export type PullPeople = {
  title: string;
  author_login: string | null;
  /** The area's owner by main's owners file (lib/judgedDiff parseOwners), or null when the file or its area is missing. */
  area_owner: { user_id: string; name: string } | null;
  /** Main's engineers file: one `<codecast user id> <name>` a line; null when GitHub could not be read (none is not []). */
  engineers: Array<{ user_id: string; name: string }> | null;
};

export type PullRead =
  | { open: false }
  | { open: true; head_sha: string; unreadable: string; judges?: string[]; people: PullPeople }
  | {
      open: true; head_sha: string; judged: string[]; key: string; whole_key?: string; judges: string[]; reverts: boolean; requested_by?: string; people: PullPeople;
      base_sha: string; paths: string[]; default_branch: string;
      /** Where main's mechanism file is (lib/automaticReview MECHANISM_FILE, beside the judges file): read only when the automatic review runs. */
      mechanism_path: string;
    };

/** Main's engineers file: `<codecast user id> <name>` a line, blank and "#" lines skipped. */
export function parseEngineers(text: string): Array<{ user_id: string; name: string }> {
  return text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).flatMap((l) => {
    const m = /^(\S+)\s+(.+)$/.exec(l);
    return m ? [{ user_id: m[1], name: m[2].trim() }] : [];
  });
}

/** Everything the rule reads from GitHub for one pull request. Never throws past the head: a failure is unreadable. */
export async function readPull(repository: string, prNumber: number, token: string, judgesPath: string): Promise<PullRead> {
  const pr = await fetchPRFiles(repository, prNumber, token);
  if (pr.state !== "open" || !pr.head_sha) return { open: false };
  return readChange(repository, token, judgesPath, {
    head: pr.head_sha, main: pr.default_branch ?? pr.base_ref ?? "main", files: pr.paths, complete: pr.complete && pr.paths.length < PR_FILES_CAP,
    title: pr.title ?? "", author_login: pr.author_login ?? null, messages: () => prMessages(repository, token, prNumber),
  });
}

/** GitHub lists at most this many files in a comparison. */
const COMPARE_FILES_CAP = 300;

/**
 * The same for a run's landing commit, with no pull request: the change is the comparison of the default branch with
 * the commit (its files, merge base and commit messages), titled by the run. Not open when GitHub does not have the
 * commit yet (a rebase is recorded before its push) or the default branch already holds it (it landed).
 */
export async function readLanding(repository: string, sha: string, token: string, judgesPath: string, title: string): Promise<PullRead> {
  let main = "main";
  try {
    const repo = await rest(`${GITHUB}/repos/${repository}`, token);
    main = repo.json?.default_branch ?? main;
    const compare = await rest(`${GITHUB}/repos/${repository}/compare/${encodeURIComponent(main)}...${sha}`, token);
    if (compare.status === 404 || !compare.json) return { open: false };
    if (!compare.json.ahead_by) return { open: false };
    const commits: any[] = compare.json.commits ?? [];
    const files: PRPath[] = compare.json.files ?? [];
    const merge_base: string | undefined = compare.json.merge_base_commit?.sha;
    return readChange(repository, token, judgesPath, {
      head: sha, main, files, complete: files.length < COMPARE_FILES_CAP && commits.length === compare.json.ahead_by, merge_base, title,
      author_login: commits.at(-1)?.author?.login ?? null, messages: async () => commits.map((c) => String(c.commit?.message ?? "")),
    });
  } catch (error) {
    return { open: true, head_sha: sha, unreadable: `GitHub (${(error instanceof Error ? error.message : String(error)).slice(0, 60)})`, people: { title, author_login: null, area_owner: null, engineers: null } };
  }
}

/**
 * What the rule reads for a change, once its files are known: main's judges, owners and engineers files, the judged
 * paths and both diff keys against the merge base, and the commits' Requested-by and revert lines. Never throws past
 * the head: a failure is unreadable.
 */
async function readChange(repository: string, token: string, judgesPath: string, c: {
  head: string; main: string; files: PRPath[]; complete: boolean; title: string; author_login: string | null;
  /** Known already (a landing's comparison); else read from GitHub's comparison with main. */
  merge_base?: string;
  messages: () => Promise<string[]>;
}): Promise<PullRead> {
  const { head, main } = c;
  const changed = c.files.flatMap(pathsOf);
  const beside = (name: string) => `${judgesPath.includes("/") ? judgesPath.slice(0, judgesPath.lastIndexOf("/") + 1) : ""}${name}`;
  const onMain = async (path: string) => {
    const r = await rest(`${GITHUB}/repos/${repository}/contents/${encodePath(path)}?ref=${encodeURIComponent(main)}`, token, { accept: "application/vnd.github.raw+json" });
    return r.status === 404 ? null : r.text ?? "";
  };
  const people: PullPeople = { title: c.title, author_login: c.author_login, area_owner: null, engineers: null };
  try {
    const [ownersText, engineersText] = await Promise.all([onMain(beside("owners.txt")), onMain(beside("engineers.txt"))]);
    const owners = ownersText === null ? [] : parseOwners(ownersText);
    people.engineers = engineersText === null ? [] : parseEngineers(engineersText);
    people.area_owner = ownerOf(changed, owners);
    const judgesText = await onMain(judgesPath);
    if (judgesText === null) return { open: true, head_sha: head, unreadable: `${judgesPath} on ${main}`, people };
    const judges = parseJudges(judgesText);
    if (!c.complete) return { open: true, head_sha: head, unreadable: "every file (over 3,000, or GitHub cut the list short)", judges, people };
    const mb = c.merge_base ?? (await rest(`${GITHUB}/repos/${repository}/compare/${encodeURIComponent(main)}...${head}`, token)).json?.merge_base_commit?.sha;
    if (!mb) return { open: true, head_sha: head, unreadable: `the merge base with ${main}`, judges, people };
    // A `name#key` entry judges a file of that name only when its key's value changed: read both sides to decide.
    const byKey = changed.filter((p) => !isJudged(p, judges) && keyEntriesFor(p, judges).length);
    const sides = byKey.length ? await readObjects(repository, token, byKey.flatMap((p) => [{ sha: mb, path: p, text: true }, { sha: head, path: p, text: true }])) : null;
    const keyHits = byKey.filter((p) => keyEntriesFor(p, judges).some((k) => keyChanged(sides!.text(mb, p), sides!.text(head, p), k.key)));
    const judged = judgedPaths(changed, judges, keyHits);
    // The area is the judged files' when there are any.
    if (judged.length) people.area_owner = ownerOf(judged, owners) ?? people.area_owner;
    const rebuilt = pathDiffsOf(await withSides(repository, token, c.files, mb, head, (p) => judged.includes(p)), (p) => judged.includes(p));
    if ("unreadable" in rebuilt) return { open: true, head_sha: head, unreadable: `${rebuilt.unreadable}'s diff`, judges, people };
    const key = await diffKey(rebuilt.diffs);
    const whole_key = await wholeKey(repository, token, c.files, mb, head);
    const messages = await c.messages();
    const asker = requestedBy(messages);
    // The Captain's exemption is for a change of reverts only: one other commit and it is judged like any.
    return {
      open: true, head_sha: head, judged, key, ...(whole_key ? { whole_key } : {}), judges, reverts: messages.length > 0 && messages.every((m) => revertedShas(m).length > 0), ...(asker ? { requested_by: asker } : {}), people,
      base_sha: mb, paths: changed, default_branch: main, mechanism_path: beside(MECHANISM_FILE),
    };
  } catch (error) {
    return { open: true, head_sha: head, unreadable: `GitHub (${(error instanceof Error ? error.message : String(error)).slice(0, 60)})`, people };
  }
}
