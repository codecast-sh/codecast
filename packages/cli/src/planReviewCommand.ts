// `cast plan review <file>`: put a plan that lives in a file of the session's folder up for review, and end the turn.
// The answer wakes the session: approved, or every note with its quote and file:line, and the agent edits the file and
// runs the command again (round 2 of the same plan). `--check` asks whether the file is, byte for byte, the text a
// person approved: it exits 0 only then, so an agent that was told to start can prove the file did not move.
//
// Only a file inside the session's folder goes up. The folder is the one the session's row recorded (its repository's
// root, its worktree, its directory), asked of the server and never taken from the shell the command runs in; the
// server holds the same line on the root it is told. The file is judged after resolving links; it must be a regular file under the
// size limit (shared contracts/planReview.ts: 200 000 bytes, which fits a Convex document with its doc copy).
import * as fs from "node:fs";
import * as path from "node:path";
import { planFileRefusal } from "@codecast/shared/contracts/planReview";
import { isSecretFile } from "./secretFileNames.js";

export interface PlanReviewDeps {
  post: (route: string, body: Record<string, unknown>) => Promise<any>;
  sessionId: string | null;
  /** Where the command runs: a relative file name is read from here. The session's folder is the server's to name. */
  cwd: string;
  say: (line: string) => void;
}

export interface PlanReviewOptions {
  check?: boolean;
  json?: boolean;
}

/**
 * A path as the disk spells it. `fs.realpathSync` keeps the letters it was given, so on a disk that ignores case `docs/Plan.md` and
 * `docs/plan.md` would be two plans of one file; the native call returns the disk's own spelling, so both are one.
 */
const realPath = (p: string): string => fs.realpathSync.native(p);

/** The file's relative path and text, or the reason it cannot go up. Opened once, without following a link at the last step, so what was judged is what is read. */
export function readPlanFile(folder: string, file: string, cwd: string = folder): { path: string; text: string } | { error: string } {
  let real: string;
  let root: string;
  try {
    root = realPath(folder);
    real = realPath(path.resolve(cwd, file));
  } catch {
    return { error: `${file} does not exist` };
  }
  // A plan goes up for others to read: a key, a credential or an .env never does, under the name it was typed or the one it leads to.
  if (isSecretFile(path.basename(file)) || isSecretFile(path.basename(real))) return { error: `${file} looks like a secret file (a key, a credential or an .env), and a plan goes up for others to read: copy the plan into a .md file` };
  const relative = path.relative(root, real).split(path.sep).join("/");
  const inside = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  let fd: number | undefined;
  try {
    // Judged before it is opened, since opening a pipe waits for a writer; opened without a link at the last step, and
    // the open file must be the one judged, so what was checked is what is read.
    const before = fs.lstatSync(real);
    const early = planFileRefusal(file, { relative: inside ? relative : `../${path.basename(real)}`, isFile: before.isFile(), bytes: before.size });
    if (early) return { error: early };
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (stat.ino !== before.ino || stat.dev !== before.dev) return { error: `${file} changed while it was read: run the command again` };
    // The name is resolved again now the file is open: a link swapped in between leads somewhere other than what was judged.
    if (realPath(path.resolve(cwd, file)) !== real) return { error: `${file} changed while it was read: run the command again` };
    const bytes = fs.readFileSync(fd);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { error: `${file} is not valid UTF-8 text: save it as UTF-8, then run the command again` };
    }
    const second = planFileRefusal(file, { relative, isFile: true, bytes: bytes.length, text });
    return second ? { error: second } : { path: relative, text };
  } catch (err) {
    return { error: `${file} cannot be read: ${(err as Error).message}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const within = (root: string, real: string): boolean => {
  const relative = path.relative(root, real);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/**
 * The session's folder the file sits in, from the folders its row recorded, compared as resolved paths on this machine
 * (/tmp and /private/tmp are one place). Of several that hold it, the outermost: the repository's root, so the plan's
 * path, and with it the plan, is the same whichever folder of the session the agent runs from.
 */
export function pickPlanRoot(folders: string[], file: string, cwd: string): { root: string } | { error: string } {
  if (folders.length === 0) return { error: "This session has no folder on record, so there is no folder to read a plan from" };
  let real: string;
  try {
    real = realPath(path.resolve(cwd, file));
  } catch {
    return { error: `${file} does not exist` };
  }
  const roots = folders.flatMap((f) => { try { return [{ folder: f, real: realPath(f) }]; } catch { return []; } });
  const holding = roots.filter((r) => within(r.real, real)).sort((a, b) => a.real.length - b.real.length);
  if (holding.length) return { root: holding[0].folder };
  return { error: `${file} is outside the session's folder (${folders.join(", ")}): a plan to review is a file of the folder the session runs in` };
}

/** The plan's title: its first heading, else the file's name without its extension. */
export function planFileTitle(text: string, relative: string): string {
  return text.match(/^#+\s+(.+)$/m)?.[1]?.trim() || path.basename(relative, path.extname(relative));
}

/** Runs the verb; the number is the exit code. */
export async function runPlanReview(deps: PlanReviewDeps, file: string, opts: PlanReviewOptions = {}): Promise<number> {
  if (!deps.sessionId) {
    console.error("Error: cast plan review needs the session that asks: run it from inside the agent session");
    return 1;
  }
  const route = "/cli/plan/review";
  const known = await deps.post(route, { session_id: deps.sessionId, folders: true });
  const picked = known?.error ? { error: String(known.error) } : pickPlanRoot(Array.isArray(known?.folders) ? known.folders : [], file, deps.cwd);
  if ("error" in picked) {
    console.error(`Error: ${picked.error}`);
    return 1;
  }
  const read = readPlanFile(picked.root, file, deps.cwd);
  if ("error" in read) {
    console.error(`Error: ${read.error}`);
    return 1;
  }
  const base = { session_id: deps.sessionId, path: read.path, text: read.text, root: picked.root };
  if (opts.check) {
    const answer = await deps.post(route, { ...base, check: true });
    if (opts.json) deps.say(JSON.stringify(answer));
    else deps.say(checkLine(answer, file));
    return answer.state === "approved" && !answer.page_edited ? 0 : 1;
  }
  const answer = await deps.post(route, { ...base, title: planFileTitle(read.text, read.path), project_path: picked.root });
  if (opts.json) {
    deps.say(JSON.stringify(answer));
    return 0;
  }
  for (const line of askedLines(answer, file)) deps.say(line);
  return 0;
}

/** What the agent reads when the plan's page holds words a person wrote after the approval: not a clean approval, since the file is no longer what the person left. */
const pageEditedLine = (file: string, plan?: string): string =>
  `the plan's page holds a newer text, written by a person after the approval. Read it first (cast plan show ${plan ?? "<plan>"} --json, doc_content), then edit ${file} to match what you will build and run cast plan review ${file} again`;

export function checkLine(answer: { state?: string; round?: number; short_id?: string; page_edited?: boolean; plan?: string }, file: string): string {
  switch (answer.state) {
    case "approved": return answer.page_edited ? `not approved: round ${answer.round} was approved, but ${pageEditedLine(file, answer.plan)}` : `approved: ${file} is the text approved in round ${answer.round}`;
    case "waiting": return `not approved: round ${answer.round} is still waiting for its review (${answer.short_id ?? "open"})`;
    case "changes": return `not approved: changes were requested on round ${answer.round}`;
    default: return `not approved: this text of ${file} was never approved${answer.round ? ` (the last round, ${answer.round}, was another text)` : ""}. Run cast plan review ${file} and end your turn`;
  }
}

export function askedLines(answer: { state?: string; plan?: string; round?: number; short_id?: string; title?: string; existing?: boolean; page_edited?: boolean }, file: string): string[] {
  const named = `${answer.title ? `"${answer.title}"` : "the plan"} (${answer.plan ?? "plan"}), round ${answer.round}`;
  if (answer.state === "approved") return answer.page_edited ? [`Round ${answer.round} of ${answer.title ? `"${answer.title}"` : "the plan"} (${answer.plan ?? "plan"}) is approved for this file, but ${pageEditedLine(file, answer.plan)}. Do not start yet.`] : [`Already approved: ${named}. Start.`];
  return [
    `${answer.existing ? "Still waiting for review" : "Review requested"}: ${named}${answer.short_id ? ` as ${answer.short_id}` : ""}.`,
    `End your turn now. The answer wakes you: approved, or each note with its quote and file:line.`,
    `After changes, edit ${file} and run cast plan review ${file} again: that is the next round of the same plan. Before you start on an approved plan, run cast plan review ${file} --check.`,
  ];
}
