import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_ROUTES } from "./lib/noMemory";
import { SESSION_WORD_READS } from "./noMemory.words.ledger.testkit";

// A session's words (its title, subtitle, summary, headline, state line, first prompt) must reach an agent only through
// `wordOf` (lib/searchSelf.ts), which leaves out a session the agent is not told of. This reads the source, in two ways.
//
// 1. In every module a /cli route reaches, the direct reads of such a field are counted (noMemory.words.ledger.testkit.ts).
//    A new one, or a module with reads that a route newly reaches, fails until it goes through `wordOf` or a person adds it to
//    the ledger. A module no route reaches is not counted: its reads answer no agent.
// 2. A function a /cli route calls itself, with a direct read in its body, must sit behind MEMORY_ROUTES (so the gate and its
//    per-route tests decide what it answers), or be named in EXEMPT with the reason its reads are not session words.
//
// What it does not do: follow a route into the helpers it calls. A read in a helper under a route is counted, and what the route answers is what the sweep and the per-route tests look at.

const ROOT = new URL(".", import.meta.url).pathname;
const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (name === "_generated" || name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith(".ts") && !/\.test\.ts$|\.testkit\.ts$/.test(name)) out.push(path);
  }
  return out;
};
const SRC = new Map(walk(ROOT).map((p) => [p.slice(ROOT.length, -3), readFileSync(p, "utf8")]));

/** A field that holds a session's words, read off a row the code names like a session. */
const READ = /\b(conv|conversation|conv\w*|c|session|parent|spawner|origin|original|standing|primary|thread)\??\.(title|subtitle|idle_summary|headline|thread_state|first_prompt)\b|\b(session_title|conversation_title|parent_title)\b/g;
const readsIn = (text: string) => (text.match(READ) ?? []).length;

const ROUTE_FILES = [...SRC].filter(([, s]) => /\b(cliRoute|registerCliRoute)\(/.test(s));
const refsOf = (s: string) => [...s.matchAll(/\b(?:api|internal)(?: as any\))?\)?\.([A-Za-z0-9_]+)\./g)].map((m) => m[1]);
const importsOf = (file: string, s: string) => [...s.matchAll(/from "(\.[^"]+)"/g)].map((m) => {
  const stack: string[] = file.includes("/") ? file.split("/").slice(0, -1) : [];
  for (const part of m[1].split("/")) { if (part === ".") continue; if (part === "..") stack.pop(); else stack.push(part); }
  return stack.join("/").replace(/\.js$/, "");
});

/** The modules a /cli route reaches: the ones its file names, and what each imports or names in turn. */
function reached(): Set<string> {
  const seen = new Set<string>();
  const queue = ROUTE_FILES.flatMap(([file, s]) => [file, ...refsOf(s)]);
  while (queue.length) {
    const file = queue.pop()!;
    const s = SRC.get(file);
    if (seen.has(file) || s === undefined) continue;
    seen.add(file);
    queue.push(...refsOf(s), ...importsOf(file, s));
  }
  return seen;
}

type Called = { path: string; module: string; fn: string };
/** Each route whose handler calls one function by `api.<module>.<fn>`. A route registered in a loop or under a computed path is not resolved here. */
function calledByRoutes(): Called[] {
  const called: Called[] = [];
  for (const [, s] of ROUTE_FILES) {
    for (const part of s.split(/\b(?:registerCliRoute\(http, |cliRoute\()/).slice(1)) {
      const head = part.slice(0, 700);
      const path = /^"(\/cli\/[^"]+)"/.exec(head)?.[1];
      const ref = /\b(?:api|internal)(?: as any\))?\)?\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/.exec(head.split(/\n(?:cliRoute|registerCliRoute)/)[0]);
      if (path && ref) called.push({ path, module: ref[1], fn: ref[2] });
    }
  }
  return called;
}
function bodyOf(module: string, fn: string): string | null {
  const s = SRC.get(module);
  const at = s === undefined ? -1 : s.search(new RegExp(`\\bexport (?:const|async function|function) ${fn}\\b`));
  if (!s || at < 0) return null;
  const rest = s.slice(at + 1);
  const end = rest.search(/\nexport /);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Routes whose function reads fields that look like a session's words and are not: the reason, per route. */
const EXEMPT: Record<string, string> = {
  "/cli/work/resume": "the titles it reads are a task's and its subtasks' (`c` is a task row), never a session's",
  "/cli/sessions/retire": "answers short_id and a reason only; the match is a session variable that is never put in the answer",
};

describe("a session's words are read in counted places only", () => {
  test("the direct reads of each module a route reaches are the ledger's", () => {
    const counts = Object.fromEntries([...reached()].map((file) => [file, readsIn(SRC.get(file)!)] as const).filter(([, n]) => n > 0));
    expect(counts, "a read was added (use wordOf, or add it to the ledger), removed (lower the ledger), or a route reaches a module it did not").toEqual(SESSION_WORD_READS);
  });

  test("a function a route calls itself, with a direct read in its body, is behind the gate", () => {
    const called = calledByRoutes();
    // The scan resolves most routes; a drop means the way routes are written changed and this stopped looking.
    expect(called.length).toBeGreaterThan(550);
    const open = called
      .filter((r) => { const body = bodyOf(r.module, r.fn); return body !== null && readsIn(body) > 0; })
      .map((r) => r.path)
      .filter((path) => !(path in MEMORY_ROUTES) && !(path in EXEMPT));
    expect(open, "an open route whose function reads a session's words: gate it (lib/noMemory.ts, with a hides or targets rule) or name it in EXEMPT with the reason").toEqual([]);
    expect(Object.keys(EXEMPT).filter((p) => !called.some((r) => r.path === p)), "an exemption for a route that is not there").toEqual([]);
    expect(Object.keys(EXEMPT).filter((p) => p in MEMORY_ROUTES), "an exemption for a route that is gated now").toEqual([]);
  });
});
