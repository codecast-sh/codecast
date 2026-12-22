import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { composerLimit, composerLimitLabel } from "./composerLimit";

// A person pastes a long prompt into the phone's composer and every character
// of it is there when they send. The box itself has no ceiling; a receiver
// that has one holds the send and shows the count, and the text stays.

describe("composerLimit", () => {
  test("a box with no limit takes any length", () => {
    const pasted = "x".repeat(250_000);
    expect(composerLimit(pasted, undefined)).toEqual({ over: false, count: 0 });
    expect(composerLimit(pasted, null)).toEqual({ over: false, count: 0 });
  });

  test("text up to the limit sends", () => {
    expect(composerLimit("x".repeat(8_000), 8_000).over).toBe(false);
    expect(composerLimit("", 8_000).over).toBe(false);
  });

  test("past the limit the send is held and the count is what would go out", () => {
    expect(composerLimit("x".repeat(8_412), 8_000)).toEqual({ over: true, count: 8_412 });
  });

  test("padding alone never holds a send: the trimmed text is what goes out", () => {
    expect(composerLimit(`${"x".repeat(8_000)}\n\n  `, 8_000).over).toBe(false);
    expect(composerLimit(`  ${"x".repeat(8_001)}  `, 8_000)).toEqual({ over: true, count: 8_001 });
  });

  test("the count reads as typed over allowed", () => {
    expect(composerLimitLabel(8_412, 8_000)).toBe("8,412 / 8,000");
    expect(composerLimitLabel(32_001, 32_000)).toBe("32,001 / 32,000");
  });
});

// React Native's `maxLength` on a multi-line box cuts a paste to what still
// fits and then refuses every further character, silently (the session
// composer carried `maxLength={10000}` from its first commit until 2026-12-20).
// bun cannot mount a native text field, so this reads the source: no
// multi-line box on the phone caps itself natively.

const root = join(import.meta.dir, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

/** Each `<TextInput …>` opening tag in a source, attributes included. */
function textInputTags(source: string): string[] {
  const tags: string[] = [];
  for (let at = source.indexOf("<TextInput"); at !== -1; at = source.indexOf("<TextInput", at + 1)) {
    if (/[\w.]/.test(source[at + "<TextInput".length] ?? "")) continue;
    let depth = 0;
    let quote: string | null = null;
    for (let i = at; i < source.length; i++) {
      const ch = source[i];
      if (quote) { if (ch === quote && source[i - 1] !== "\\") quote = null; continue; }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") depth--;
      else if (ch === ">" && depth === 0) { tags.push(source.slice(at, i + 1)); break; }
    }
  }
  return tags;
}

const attr = (tag: string, name: string) => new RegExp(`(^|\\s)${name}(\\s|=|/|>)`).test(tag);

// A short labelled field whose limit the label states may cap itself; a box a
// person writes or pastes a message into may not.
const SHORT_FIELDS: Record<string, string> = {
  "app/person/[id].tsx": "the profile's one-line focus (PROFILE_FOCUS_MAX, as web's field)",
};

describe("no message box cuts what is pasted into it", () => {
  test("the scanner reads a tag with arrows, braces and quotes in it", () => {
    const tags = textInputTags(`<TextInput onFocus={() => f(a > b)} placeholder="a > b" multiline maxLength={5} />\n<TextInputish />`);
    expect(tags).toHaveLength(1);
    expect(attr(tags[0], "multiline") && attr(tags[0], "maxLength")).toBe(true);
  });

  test("no multi-line TextInput carries a native maxLength", () => {
    const capped: string[] = [];
    let multiline = 0;
    for (const dir of ["app", "components"]) {
      for (const path of sourceFiles(join(root, dir))) {
        const file = relative(root, path);
        for (const tag of textInputTags(readFileSync(path, "utf8"))) {
          if (!attr(tag, "multiline")) continue;
          multiline++;
          if (attr(tag, "maxLength") && !SHORT_FIELDS[file]) capped.push(file);
        }
      }
    }
    // The scan found the boxes it is meant to judge.
    expect(multiline).toBeGreaterThan(5);
    expect(capped).toEqual([]);
  }, 120_000);
});
