import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeLines, walkSources, WEB_ROOT, MOBILE_ROOT } from "./sourceWalk";

// One agent at the root (docs/architecture/org-staffing.md S22): the word
// anchor leaves every surface a person reads. Where a sentence needs the
// thing it says the role's name, or "the workspace's agent". The tables, the
// functions, the routes and the `cast anchor` command keep their names, so
// this guard reads only what a person reads: string literals and JSX text,
// never identifiers, never comments.

const REPO = join(WEB_ROOT, "..", "..");
const ROOTS = [
  join(WEB_ROOT, "app"), join(WEB_ROOT, "components"), join(WEB_ROOT, "lib"), join(WEB_ROOT, "hooks"),
  join(MOBILE_ROOT, "app"), join(MOBILE_ROOT, "components"), join(MOBILE_ROOT, "lib"),
  join(REPO, "packages", "cli", "src"),
  join(REPO, "packages", "shared", "contracts"),
  join(REPO, "packages", "convex", "convex"),
];

// The word on its own: not a path (/anchor), a handle (@anchor), a field
// (anchor_id), a key (anchor.toggle, anchors:), a class (anchor-panel), a
// verb (anchored, anchoring), and not the command name (cast anchor …).
const WORD = /(?<![\w@#/._:$-])anchors?(?![\w./_:-])/i;
const COMMAND = /cast anchor\b/gi;

// What a person reads on a code line: every quoted string with its `${…}`
// code cut out, and JSX text. A bare lowercase token ("anchor", "anchors")
// is a key, a table, a route or an icon name, never a sentence; a bare
// "Anchor" is a name a person sees.
function readable(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    const s = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ");
    if (/^\s*\S+\s*$/.test(s) && s.trim() !== "Anchor" && s.trim() !== "Anchors") continue;
    out.push(s);
  }
  for (const m of line.matchAll(/>([^<>{}]+)</g)) out.push(m[1]);
  return out;
}

// Verb sense and page anatomy a person reads correctly: "anchored to this
// line", "Anchor the link at a line". One entry per line, path:line-text.
const ALLOWED: ReadonlyArray<[string, string]> = [
  // A link's #msg-<id> fragment, and a comment pinned to a line: the verb.
  ["packages/cli/src/index.ts", "Anchor the link at a line"],
  ["packages/cli/src/index.ts", "#msg-<id> anchor"],
  ["packages/cli/src/index.ts", "to anchor the exact message"],
  ["packages/cli/src/index.ts", "(no anchor)"],
  ["packages/cli/src/index.ts", "message line to anchor"],
  ["packages/cli/src/prCommand.ts", "Anchor the comment"],
  ["packages/cli/src/prCommand.ts", "anchors nothing"],
  ["packages/web/app/(marketing)/compare/comparisons.ts", "anchor to"],
  ["packages/web/app/(marketing)/compare/comparisons.ts", "anchors a comment"],
  ["packages/convex/convex/githubWebhooks.ts", "const where = comment.path"],
  ["packages/convex/convex/artifactMarkdown.ts", 'class="anchor"'],
  // The analyzer's vocabulary rule names the word so the page never carries it.
  ["packages/cli/src/orgInit.ts", "invented_words"],
  // The team icon set has a boat anchor.
  ["packages/web/components/TeamIcon.tsx", 'anchor: "Anchor"'],
  ["packages/mobile/app/(tabs)/chat.tsx", "anchor: '⚓'"],
  ["packages/mobile/app/(tabs)/tasks.tsx", "anchor: '⚓'"],
  // Apple's code requirement language (a certificate trust anchor), copied
  // verbatim from codesign into the MDM profile and imsg's pin; no person reads it.
  ["packages/convex/convex/managedDevices.ts", "and anchor apple generic and"],
  ["packages/cli/src/imsg/pin.ts", "'anchor apple generic and identifier"],
];

describe("the word anchor is retired from what a person reads (S22)", () => {
  test("no string a person reads says anchor", () => {
    // Only a file holding the letters can hold the word. git grep finds them
    // without reading 70 MB of source into this process, which under a loaded
    // machine ran this test past its timeout; the walk still decides which
    // files count, and the tokenizer below runs only on lines with the letters.
    const grep = Bun.spawnSync(["git", "grep", "-l", "-i", "--untracked", "-e", "anchor", "--", ...ROOTS.map((r) => r.slice(REPO.length + 1))], { cwd: REPO });
    expect(grep.exitCode === 0 || grep.exitCode === 1).toBe(true);
    const mentions = new Set(grep.stdout.toString().split("\n").filter(Boolean));
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const file of walkSources(root)) {
        const rel = file.slice(REPO.length + 1);
        if (!mentions.has(rel)) continue;
        const text = readFileSync(file, "utf8");
        for (const { line, n } of codeLines(text)) {
          if (!/anchor/i.test(line)) continue;
          const hit = readable(line).some((s) => WORD.test(s.replace(COMMAND, "")));
          if (!hit) continue;
          if (ALLOWED.some(([f, text]) => rel === f && line.includes(text))) continue;
          offenders.push(`${rel}:${n}: ${line.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
