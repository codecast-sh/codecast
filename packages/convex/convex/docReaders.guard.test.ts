import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A doc shared with someone by name (docs.readers) is a pointer the temporary delete's last check finds by reading
// the boards written since the session began (lib/temporaryFullTrace, the boards step, index by_type_updated).
// That read is complete only while two things hold, and nothing in the type system keeps them:
//   1. `readers` is written in one place, callStage.grantRoomBoard, and only on a doc that is a board.
//   2. A board never becomes another type, so no doc with readers is ever missed for not being a board. Every retype
//      goes through docTypeChangeAllowed (packages/shared/docs), which refuses to turn a board into anything else.
// This reads the source: a write call that names `readers`, an assignment of it to an update bag, or a retype on a bag
// that skips the check fails here and has to be dealt with in the delete's check first. What it cannot see is a bag
// built whole as a literal and passed by name (`const fields = { readers }; patch(id, fields)`).

const SOURCES = (() => {
  const out: Array<{ file: string; src: string }> = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "_generated" || entry.name === "node_modules") continue;
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), name);
      else if (entry.name.endsWith(".ts") && !entry.name.includes(".test.") && !entry.name.includes(".testkit.")) {
        out.push({ file: name, src: readFileSync(join(dir, entry.name), "utf8").replace(/(^|\s)\/\/[^\n]*/g, "$1") });
      }
    }
  };
  walk(import.meta.dir, "");
  return out;
})();

/** The text of one call, from its opening paren to the match. */
function callText(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

function enclosingName(src: string, at: number): string {
  const m = [...src.slice(0, at).matchAll(/(?:export\s+)?(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)\s*=/g)].pop();
  return m ? (m[1] ?? m[2]) : "<top>";
}

/** The text without what its array literals hold: a list built from a local called `readers` writes no such field. */
function withoutArrays(text: string): string {
  let out = text;
  for (let before = ""; before !== out; ) {
    before = out;
    out = out.replace(/\[[^[\]]*\]/g, "0");
  }
  return out;
}

/** A `readers` key of an object literal (named, shorthand or quoted), or a spread of one. A value called `readers` is neither. */
const READERS_KEY = /[{,]\s*(?:readers\s*[:,}]|["']readers["']\s*:)|\.\.\.[\w.?]*readers\b/;

/** `file:line` of every assignment to `field` on some object: `updates.readers = ...`, `patch["readers"] = ...`. */
function assignmentsOf(field: string): Array<{ at: string; near: string }> {
  const re = new RegExp(`(?:\\.${field}|\\[["']${field}["']\\])\\s*=(?![=>])`);
  return SOURCES.flatMap(({ file, src }) => {
    const lines = src.split("\n");
    return lines.flatMap((line, i) => (re.test(line) ? [{ at: `${file}:${i + 1}`, near: `${lines[i - 1] ?? ""}\n${line}` }] : []));
  });
}

/** Every `file:function` whose db write (patch, insert or replace) mentions `field` as a key or by spread. */
function writesOf(field: RegExp): Map<string, string> {
  const out = new Map<string, string>();
  for (const { file, src } of SOURCES) {
    for (const m of src.matchAll(/\.(?:patch|insert|replace)\(/g)) {
      const text = callText(src, m.index! + m[0].length - 1);
      if (field.test(withoutArrays(text))) out.set(`${file}:${enclosingName(src, m.index!)}`, `${m[0].slice(1, -1)}${text.replace(/\s+/g, " ").slice(0, 120)}`);
    }
  }
  return out;
}

const body = (file: string, name: string) => {
  const src = SOURCES.find((s) => s.file === file)!.src;
  const at = src.search(new RegExp(`(?:function\\s+${name}\\b|const\\s+${name}\\s*=)`));
  expect(at).toBeGreaterThan(-1);
  const next = src.slice(at + 1).search(/\n(?:export\s+)?(?:async\s+)?(?:function|const)\s+\w+/);
  return src.slice(at, next < 0 ? undefined : at + 1 + next);
};

// Writes of a `readers` key, and the table each lands on. Only the first is a doc's.
const READERS_WRITERS: Record<string, string> = {
  "cardRescue.ts:startReaders": "session_decisions: the card's readers (conversations)",
  "callStage.ts:grantRoomBoard": "docs: the only writer, on a private huddle's board",
  "docLimits.ts:performLimitDoc": "docs: takes a doc's own readers off while it is limited to its owner, and puts the same ones back",
  "decisionReaders.ts:registerReadersCore": "session_decisions: the card's readers (conversations)",
  "sessionDecisions.ts:askCore": "session_decisions: the card's readers (conversations)",
};

describe("docs.readers is written only on a board, in one place", () => {
  test("no write of a `readers` key outside the listed writers", () => {
    const found = writesOf(READERS_KEY);
    expect([...found.keys()].filter((k) => !(k in READERS_WRITERS)).sort()).toEqual([]);
  }, 120_000);

  test("no field of that name is set on an update bag, the way a doc update adds its other fields", () => {
    expect(assignmentsOf("readers").map((a) => a.at)).toEqual([]);
  }, 120_000);

  test("a local called readers is not taken for the field, and each way of writing the field is", () => {
    const seen = (text: string) => READERS_KEY.test(withoutArrays(text));
    for (const text of ["(t._id, { speakers, ...(readers ? { recorded_people: readers } : {}) })", "(t._id, { recorded_people: [...(t.recorded_people ?? []), ...readers] })"]) expect(seen(text)).toBe(false);
    for (const text of ["(d._id, { readers: next })", "(d._id, { title, readers })", "(d._id, { readers, title })", '(d._id, { "readers": next })', "(d._id, { ...args.readers })", "(d._id, { readers: [...old, id] })"]) expect(seen(text)).toBe(true);
  });

  test("every listed writer still writes it, and no doc insert carries it", () => {
    const found = writesOf(READERS_KEY);
    expect(Object.keys(READERS_WRITERS).filter((k) => !found.has(k))).toEqual([]);
    for (const [key, text] of found) if (/^insert\(\s*"docs"/.test(text)) throw new Error(`${key} puts readers on a new doc: ${text}`);
  }, 120_000);

  test("performLimitDoc adds nobody: it keeps the doc's own readers and writes those back", () => {
    const src = body("docLimits.ts", "performLimitDoc");
    expect(src).toContain("const { workspace, readers } = doc.owner_limit!;");
    expect(src).toContain("readers: undefined, owner_limit: { workspace: key, ...(doc.readers?.length ? { readers: doc.readers } : {}) }");
  }, 120_000);

  test("grantRoomBoard grants only on a board", () => {
    expect(body("callStage.ts", "grantRoomBoard")).toMatch(/doc_type\s*!==\s*"board"/);
  }, 120_000);
});

describe("a board never becomes another type", () => {
  test("every assignment of a doc_type to an update bag is checked by docTypeChangeAllowed on the line or the one before", () => {
    const loose = assignmentsOf("doc_type").filter((a) => !/docTypeChangeAllowed\(/.test(a.near)).map((a) => a.at);
    expect(loose).toEqual([]);
  }, 120_000);

  test("no other write sets a doc_type on a doc that exists, except the plan promotion, which refuses a board first", () => {
    const writes = writesOf(/\bdoc_type\b/);
    const known = new Set(["docs.ts:webPromoteToPlan"]);
    // A write that inserts a new doc, or patches through the checked `updates` bag, cannot retype a board.
    const retypes = [...writes].filter(([, text]) => !/^insert\(/.test(text) && !/^patch\(\s*[\w.]+\s*,\s*updates\s*\)$/.test(text));
    expect(retypes.map(([k]) => k).filter((k) => !known.has(k)).sort()).toEqual([]);
    expect(writes.has("docs.ts:webPromoteToPlan")).toBe(true);
    expect(body("docs.ts", "webPromoteToPlan")).toMatch(/docTypeChangeAllowed\(\s*doc\.doc_type\s*,\s*"plan"\s*\)/);
  }, 120_000);
});
