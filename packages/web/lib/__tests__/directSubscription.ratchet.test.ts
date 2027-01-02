import { describe, expect, test } from "bun:test";
import { checkRatchet, countMatches, parseAllowlist } from "../../../shared/ratchet";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// DIRECT SUBSCRIPTION RATCHET, web and phone.
//
// store/AGENTS.md, "Local-first is the law": what a surface draws comes from
// the store, so it is there on the first frame. A Convex subscription read
// straight into render starts empty on every mount, however often the same
// answer was drawn before. That is how a conversation came to show titles over
// grey bars and "Loading suggestions" for cards the window had already drawn.
//
// Two ways to read the server are allowed:
//   - a feeder hook, which hands each answer to the store (syncTable,
//     useConvexSync, useSyncCollection), with the surface reading the store;
//   - useStoredQuery, for an answer that has no collection of its own. It
//     keeps the answer in the store and paints it at once the next time.
//
// Every listed file says why its answer must not be painted from the store, or
// that it is debt.

const ROOT = join(import.meta.dir, "..", "..", "..");
const ALLOWLIST = join(import.meta.dir, "directSubscription.allowlist.txt");

const SUBSCRIBE = /(?<![\w$])(?:useQuery|useQueryNoThrow|usePaginatedQuery|useQueries)\s*(?:<[^()\n]*>)?\(/;
const FEEDS_STORE = /\b(?:useConvexSync|syncTable|syncRecord|applyCollectionFeed)\s*(?:<[^()\n]*>)?\(/;

// The subscription primitives themselves.
const PRIMITIVES = new Set(["web/hooks/useQueryNoThrow.ts", "web/hooks/useStoredQuery.ts", "web/hooks/useSyncCollection.ts", "web/hooks/useClockedQuery.ts"]);

// In a hook or library file each call that feeds the store accounts for one
// subscription, so a file that feeds one query may not read another directly.
const count = (src: string, rel: string) =>
  Math.max(0, countMatches(src, SUBSCRIBE) - (/^(?:web|mobile)\/(?:hooks|lib)\//.test(rel) ? countMatches(src, FEEDS_STORE) : 0));

const result = checkRatchet({
  name: "Convex answers rendered without the store",
  root: ROOT,
  dirs: ["web/app", "web/components", "web/hooks", "web/lib", "mobile/app", "mobile/components", "mobile/hooks", "mobile/lib"],
  ignoreDirs: ["__tests__"],
  exempt: (rel) => /\.(?:test|testkit)\.tsx?$/.test(rel) || PRIMITIVES.has(rel),
  count,
  allowlist: ALLOWLIST,
  fix: "An answer with no collection of its own: change the call to useStoredQuery(query, args) (hooks/useStoredQuery.ts), same arguments, and act on it only when `live`. Rows of a collection: feed them from a hook in hooks/ (useSyncCollection) and read the store. Only where a held answer would be wrong (presence, a preview of a consequential act, secrets, search) does the call stay, with a line here that says which. See Local-first in packages/web/store/AGENTS.md.",
  pruneCommand: "cd packages/web && RATCHET_WRITE=prune bun test lib/__tests__/directSubscription.ratchet.test.ts",
  minScanned: 1200,
  shrinkFloor: 1,
});

describe("direct subscription ratchet", () => {
  test("no new Convex answer is rendered without going through the store", () => {
    expect(result.problems).toEqual([]);
  }, 120_000);

  test("every listed file says why", () => {
    const silent = [...parseAllowlist(readFileSync(ALLOWLIST, "utf8"))].filter(([, { note }]) => !note).map(([key]) => key);
    expect(silent).toEqual([]);
  });

  test("the scan sees each spelling, and passes a feeder hook but not a feeding component", () => {
    for (const call of ["useQuery(q, {})", "useQuery<Row>(q)", "useQueryNoThrow(q, {}).data", "usePaginatedQuery(q)", "useQueries(qs)"]) {
      expect(count(`const x = ${call};`, "web/components/X.tsx")).toBe(1);
    }
    expect(count("const x = useStoredQuery(q, {});", "web/components/X.tsx")).toBe(0);
    const feeder = "const { data } = useQueryNoThrow(q, {});\nuseConvexSync(data, apply);";
    expect(count(feeder, "web/hooks/useSyncX.ts")).toBe(0);
    expect(count(feeder, "web/components/X.tsx")).toBe(1);
    expect(count(`${feeder}\nconst other = useQueryNoThrow(r, {}).data;`, "web/hooks/useSyncX.ts")).toBe(1);
    expect(count("// feeds syncTable\nconst x = useQuery(q);", "web/hooks/useX.ts")).toBe(1);
    expect(count("const x = convexReact.useQuery(q);", "web/hooks/useX.ts")).toBe(1);
  });
});
