// conversations.pr_status is read per person (lib/access). A file that names the field is listed here with how
// often and why, so a new place that hands it on without asking fails until it goes through that file.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { conversationForAccess } from "./conversations";

const LISTED: Record<string, number> = {
  "schema.ts": 1,
  "prShepherd.ts": 4, // writes it
  "prCli.ts": 1, // clears it on a rebind
  "prStatusTeamBackfill.ts": 2, // fills the team in, returns counts
  "conversations.ts": 2, // taken off the page's row; null on the inbox row until the stamp
  "lib/access.ts": 11, // the rule itself: a new use changes the count, but nothing here checks that it asks the rule
  "lib/sessionsTally.ts": 4, // reads the viewer's own stamped rows
};

const files = (readdirSync(import.meta.dir, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".ts") && !f.startsWith("_generated") && !/\.(test|testkit)\.ts$/.test(f));
const code = (f: string) => readFileSync(join(import.meta.dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/[^\n]*/g, "$1");

describe("who hands on a session's pull request", () => {
  test("only the listed files name the field", () => {
    const found = Object.fromEntries(files.map((f) => [f, (code(f).match(/\bpr_status\b/g) ?? []).length] as const).filter(([, n]) => n));
    expect(found).toEqual(LISTED);
  });

  test("every inbox row is stamped for its viewer", () => {
    const src = code("conversations.ts");
    const calls = [...src.matchAll(/await enrichInboxSessionRow\(/g)].map((m) => m.index!);
    expect(calls.length).toBeGreaterThan(5);
    for (const at of calls) expect(src.slice(at, at + 1200)).toContain("await stampInboxViewerFields(row, conv,");
    expect(src).toContain("await stampPrStatus(row, conv, viewerId, getDoc)");
  });

  test("the page's row leaves it out for everyone, and each page query lays it on", () => {
    const row = { _id: "c", user_id: "u", title: "x", pr_status: { number: 1 } };
    for (const access of ["owner", "team", "shared", "summary"] as const) expect(conversationForAccess(row, access, "u")).not.toHaveProperty("pr_status");
    const src = code("conversations.ts");
    expect(src.match(/\.\.\.conversationForAccess\(conversation, access(Level)?, authUserId\)/g)!.length).toBe(src.match(/\.\.\.\(await prStatusOverlay\(/g)!.length);
  });
});
