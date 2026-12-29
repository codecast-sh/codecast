import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const HELPER = "lib/limitedDoc.ts";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "_generated" || e.name === "node_modules" ? [] : sources(join(dir, e.name)))
      : /\.ts$/.test(e.name) && !/\.(test|testkit|d)\.ts$/.test(e.name) ? [join(dir, e.name)] : []);
}
const FILES = sources(ROOT).map((f) => ({ name: relative(ROOT, f), text: readFileSync(f, "utf8") }));

describe("the document attached to a decision has one reader", () => {
  // Modules that read decisions and also get another row's document by its doc_id.
  const OTHER_ROWS: Record<string, RegExp> = {
    "lib/shareToken.ts": /ctx\.db\.get\(row\.doc_id as Id<"docs">\)/, // a plan's
  };
  const GETS = /\bget\(\s*[\w.!?]*\bdoc_id\b[^)]*\)/g;

  test("the pattern sees the ways such a read is written", () => {
    for (const line of ["await ctx.db.get(row.doc_id)", "ctx.db.get(d.doc_id!)", "db.get(card.decision.doc_id as Id<\"docs\">)"]) expect(line.match(GETS)).toHaveLength(1);
    for (const line of ["await ctx.db.get(row.task_id)", "doc_id: row.doc_id"]) expect(line.match(GETS)).toBeNull();
  });

  test("no other module that reads decisions gets the row itself", () => {
    const reading = FILES.filter((f) => f.text.includes("session_decisions") && !/[sS]chema\.ts$/.test(f.name));
    expect(reading.length).toBeGreaterThan(50);
    const found = [...reading, ...FILES.filter((f) => /decision/i.test(f.name) && !reading.includes(f))]
      .filter((f) => f.name !== HELPER)
      .flatMap((f) => (f.text.match(GETS) ?? []).filter((m) => !OTHER_ROWS[f.name]?.test(`ctx.db.${m}`)).map((m) => `${f.name}: ${m}`));
    expect(found).toEqual([]);
  });

  test("the helper itself gets it, so the guard is not passing on nothing", () => {
    expect(FILES.find((f) => f.name === HELPER)!.text.match(GETS)).toHaveLength(1);
  });
});

describe("who looks at whether a document is limited", () => {
  // Access is the workspace key alone. Each place here writes something and
  // needs to know what it may write; one, HELPER, only reads, and says why.
  const ALLOWED = [
    HELPER,
    "callStage.ts", // grants on a board go into the kept readers
    "docLimits.ts", // limits and opens
    "docs.ts", // makes no plan out of a limited document
    "lib/docLimit.ts", // the field's own module
    "lib/orgChangeLog.ts", // writes no text of it to the log
    "lib/shareToken.ts", // makes no link to it
    "orgRoles.ts", // copies no line of a limited brief onto a session
    "schema.ts",
    "teamScopeSweep.ts", // recomputes the kept key
  ];

  test("only the named places, and each of them still does", () => {
    const looking = FILES.filter((f) => /\bowner_limit\b|\bisLimitedToOwner\b/.test(f.text.replace(/^\s*(\/\/|\*|\/\*).*$/gm, ""))).map((f) => f.name);
    expect(looking.sort()).toEqual([...ALLOWED].sort());
  });
});
