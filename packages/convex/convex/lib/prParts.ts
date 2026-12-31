// A pull request's fast-moving and heavy fields, kept off its row.
//
// A pull_requests row used to carry its files (with patches), commits and
// checks: 110 to 185 KB. Convex stores a whole new version of a document on
// every patch, so the merge-state sweep (behind_by and base_sha move on every
// push to the base branch) wrote 97 KB a call and the CI drain 164 KB a call,
// and those rewrites tipped prod over its 4 MiB/s write limit (ct-101301).
//
// Each group now lives in its own pull_request_parts row keyed by the pull
// request and the part, so a write rewrites only the part it changes:
//   merge    behind_by, base_sha   (the sweep)
//   checks   checks                (the CI drain)
//   files    files                 (a push's file sync)
//   commits  commits               (a push's commit sync)
//
// Reads overlay the parts onto the row. A field still present on the row wins
// over its part: it is either a row from before the move or a newer raw write,
// and the next patchPullRequest moves it into its part and strips the row.
//
// A leaf: no Convex function definitions, so any module may import it.

import type { Doc, Id } from "../_generated/dataModel";
import { prByNumber } from "./gitRefs";

export const PR_PARTS = {
  merge: ["behind_by", "base_sha"],
  checks: ["checks"],
  files: ["files"],
  commits: ["commits"],
} as const;

export type PrPart = keyof typeof PR_PARTS;
export type PrPartField = (typeof PR_PARTS)[PrPart][number];

const PART_NAMES = Object.keys(PR_PARTS) as PrPart[];
export const PR_PART_FIELDS = PART_NAMES.flatMap((part) => [...PR_PARTS[part]]) as PrPartField[];
const PART_OF = Object.fromEntries(PART_NAMES.flatMap((part) => PR_PARTS[part].map((field) => [field, part]))) as Record<PrPartField, PrPart>;

/** The parts a list row needs: what a chip or a status line draws. */
export const PR_LIST_PARTS: readonly PrPart[] = ["merge"];

type Ctx = { db: any };
type Row = Record<string, any>;

const isPartField = (key: string): key is PrPartField => Object.prototype.hasOwnProperty.call(PART_OF, key);

async function partRows(ctx: Ctx, prId: Id<"pull_requests">, parts?: readonly PrPart[]): Promise<Row[]> {
  if (!parts) {
    return await ctx.db.query("pull_request_parts").withIndex("by_pr_part", (q: any) => q.eq("pr_id", prId)).collect();
  }
  const rows = await Promise.all(parts.map((part) =>
    ctx.db.query("pull_request_parts").withIndex("by_pr_part", (q: any) => q.eq("pr_id", prId).eq("part", part)).unique(),
  ));
  return rows.filter(Boolean);
}

/** The row with its parts laid on (all of them, or only `parts`). */
export async function withPrParts<T extends Row | null | undefined>(ctx: Ctx, pr: T, parts?: readonly PrPart[]): Promise<T> {
  if (!pr) return pr;
  const rows = await partRows(ctx, pr._id, parts);
  if (!rows.length) return pr;
  const out: Row = { ...pr };
  for (const row of rows) {
    for (const field of PR_PARTS[row.part as PrPart]) {
      if (out[field] === undefined && row[field] !== undefined) out[field] = row[field];
    }
  }
  return out as T;
}

/** One pull request with every part laid on, or null. */
export async function getPullRequest(ctx: Ctx, prId: Id<"pull_requests">, parts?: readonly PrPart[]): Promise<Doc<"pull_requests"> | null> {
  return await withPrParts(ctx, (await ctx.db.get(prId)) as Doc<"pull_requests"> | null, parts);
}

/** A patch split into what goes on the row and what goes in parts. */
export function splitPrPatch(patch: Row): { main: Row; side: Partial<Record<PrPartField, unknown>> } {
  const main: Row = {};
  const side: Row = {};
  for (const [key, value] of Object.entries(patch)) (isPartField(key) ? side : main)[key] = value;
  return { main, side };
}

/** The part fields a row still carries itself. */
export function rowPartFields(pr: Row): Partial<Record<PrPartField, unknown>> {
  const out: Row = {};
  for (const field of PR_PART_FIELDS) if (pr[field] !== undefined) out[field] = pr[field];
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Write part fields, each part on its own row and only the fields that differ
 * from what that row holds. Returns how many part rows were written.
 */
export async function writePrParts(ctx: Ctx, prId: Id<"pull_requests">, values: Partial<Record<PrPartField, unknown>>): Promise<number> {
  const byPart = new Map<PrPart, Row>();
  for (const [field, value] of Object.entries(values)) {
    if (!isPartField(field)) continue;
    const part = PART_OF[field];
    byPart.set(part, { ...byPart.get(part), [field]: value });
  }
  let written = 0;
  for (const [part, fields] of byPart) {
    const row = await ctx.db.query("pull_request_parts").withIndex("by_pr_part", (q: any) => q.eq("pr_id", prId).eq("part", part)).unique();
    const changed: Row = {};
    for (const [field, value] of Object.entries(fields)) if (!same(value, row?.[field])) changed[field] = value;
    if (!Object.keys(changed).length) continue;
    if (row) {
      await ctx.db.patch(row._id, changed);
    } else {
      const doc: Row = { pr_id: prId, part };
      for (const [field, value] of Object.entries(changed)) if (value !== undefined) doc[field] = value;
      await ctx.db.insert("pull_request_parts", doc);
    }
    written++;
  }
  return written;
}

/**
 * Move the part fields a row still carries into their parts, and return the
 * patch that strips them from the row (empty when it carries none). The
 * caller applies the patch, so a move rides the write it was part of.
 */
export async function moveRowPartFields(ctx: Ctx, pr: Row, override: Partial<Record<PrPartField, unknown>> = {}): Promise<Row> {
  const held = rowPartFields(pr);
  await writePrParts(ctx, pr._id, { ...held, ...override });
  const strip: Row = {};
  for (const field of Object.keys(held)) strip[field] = undefined;
  return strip;
}

/** Remove a pull request's parts (the row is being deleted). */
export async function deletePrParts(ctx: Ctx, prId: Id<"pull_requests">): Promise<void> {
  for (const row of await partRows(ctx, prId)) await ctx.db.delete(row._id);
}

/**
 * The pull requests a check or a commit status belongs to.
 *
 * GitHub names the pull requests on a check_run when it can, but leaves the
 * list empty for forks and for checks on a branch with no PR yet. head_sha is
 * the fallback, and a sha that matches nothing simply has no PR to update.
 */
export async function prsForSha(
  ctx: { db: any },
  repository: string,
  prRefs: Array<{ number: number }> | undefined,
  headSha: string | undefined,
): Promise<Doc<"pull_requests">[]> {
  const found: Doc<"pull_requests">[] = [];
  for (const ref of prRefs ?? []) {
    const pr = await prByNumber(ctx, repository, ref.number);
    if (pr) found.push(pr);
  }
  const withChecks = (prs: Doc<"pull_requests">[]) => Promise.all(prs.map((pr) => withPrParts(ctx, pr, ["checks"])));
  if (found.length) return await withChecks(found);
  if (!headSha) return [];

  // By head, not by scanning the repository's open PRs: CI on a base branch
  // names no PR, and a busy repository sends hundreds of those per commit.
  const atHead: Doc<"pull_requests">[] = await ctx.db
    .query("pull_requests")
    .withIndex("by_repository_head", (q: any) => q.eq("repository", repository).eq("head_sha", headSha))
    .collect();
  return await withChecks(atHead.filter((pr) => pr.state === "open"));
}
