// How a notice names and opens the code change it is about (docs/architecture/changes.md CH13): by its title and chg-N,
// on its own page. Each person is told of a change only when they may read it; anyone else hears what was said before
// changes had records.
import type { Doc, Id } from "../_generated/dataModel";
import { canReadChange, changeOfPull, changeReserved, type CodeChange } from "./codeChangeRead";
import { normalizeRepository } from "./gitRefs";
import { changesLandedAs } from "./landedAs";

type Ctx = { db: any };
type Person = Id<"users">;

export const changeWords = (c: Pick<CodeChange, "title" | "short_id">): string => `${c.title} (${c.short_id})`;
export const changeLink = (c: Pick<CodeChange, "short_id">): string => `/changes/${c.short_id}`;
/** Where a notice about it goes. */
export const changeEntity = (c: Pick<CodeChange, "short_id">) => ({ entity_type: "change" as const, entity_id: c.short_id, link: changeLink(c) });

/** The change a run is an attempt at. */
export async function changeOfRun(ctx: Ctx, run: { change_id?: Id<"code_changes"> } | null | undefined): Promise<CodeChange | null> {
  return run?.change_id ? ((await ctx.db.get(run.change_id)) ?? null) : null;
}

/** These people, split by whether they may read the change. */
export async function readersOf(ctx: Ctx, change: CodeChange, people: ReadonlyArray<Person>): Promise<{ readers: Person[]; others: Person[] }> {
  const can = await Promise.all(people.map((id) => canReadChange(ctx, id, change)));
  return { readers: people.filter((_, i) => can[i]), others: people.filter((_, i) => !can[i]) };
}

/** The change a pull request belongs to (rule 6: one, whatever workspace it is in), when this person may read it. */
export async function changeOfPullFor(ctx: Ctx, person: Person, repository: string, number: number): Promise<CodeChange | null> {
  const repo = normalizeRepository(repository);
  if (!repo) return null;
  const change = await changeOfPull(ctx, repo, number);
  return change && !changeReserved(change) && (await canReadChange(ctx, person, change)) ? change : null;
}

/**
 * What a deploy carried, as this person may see it: the one change, when the deploy's commits are known and all of them
 * are its, and whether it carried any.
 */
export async function changesOfDeployFor(ctx: Ctx, person: Person, deploy: Pick<Doc<"deploys">, "repository" | "workspace" | "sha" | "commits">): Promise<{ only: CodeChange | null; any: boolean }> {
  const commits = (deploy.commits ?? []).map((c) => c.sha.toLowerCase());
  const shas = commits.length ? commits : deploy.sha ? [deploy.sha] : [];
  const mine: CodeChange[] = [];
  // Another workspace's record of the same landing is the same change twice.
  for (const c of await changesLandedAs(ctx, deploy.repository, shas)) if (c.workspace === deploy.workspace && (await canReadChange(ctx, person, c))) mine.push(c);
  const [first] = mine;
  const held = new Set(first ? [first.landed_sha, ...(first.landed_shas ?? [])].map((s) => s?.toLowerCase()) : []);
  return { only: first && mine.length === 1 && commits.length > 0 && commits.every((s) => held.has(s)) ? first : null, any: mine.length > 0 };
}
