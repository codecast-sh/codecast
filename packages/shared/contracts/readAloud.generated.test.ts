// Documents made at random out of prose, fences, quotes, lists, headings and
// indented code, each code part carrying a marker word that must never be said
// and each prose part a marker word that must always be. The shapes are the ones
// a model writes: fences opened on a list line with the body at column 0,
// indented or quoted fence marks inside a fence, indented code right under a
// heading or a list item.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { speakableText } from "./readAloud";

// A slow or busy machine takes several times as long as this one: the replies are the same, the limit is not.
setDefaultTimeout(60_000);

const F3 = "`".repeat(3);
const F4 = "`".repeat(4);
const T3 = "~".repeat(3);

/** A small seeded generator: the same seed is the same document. */
function rng(seed: number) {
  let a = seed >>> 0 || 1;
  const next = () => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return a / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  return { int, pick, chance: (p: number) => next() < p };
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const word = (n: number) => `${LETTERS[n % 26]}${LETTERS[Math.floor(n / 26) % 26]}${LETTERS[Math.floor(n / 676) % 26]}`;

type Part = { text: string; prose: string[]; code: string[] };

function make(seed: number): { doc: string; prose: string[]; code: string[] } {
  const r = rng(seed);
  let n = 0;
  const pm = () => `prose${word(n++)}`;
  const cm = () => `code${word(n++)}`;
  const sp = (k: number) => " ".repeat(k);

  /** A fence: any mark, any info, at any indent, in a list item or a quote, with decoy marks in its body. */
  const fence = (): Part => {
    const mark = r.pick([F3, T3, F4]);
    const ch = mark[0]!;
    const info = r.pick(["", "ts", "bash", "md"]);
    const inner = r.pick(["quoted", "indented", "short", "info", "none"]);
    const m = cm();
    const m2 = cm();
    const shortMark = mark.length > 3 ? mark.slice(0, 3) : ch.repeat(3);
    const decoy = (inner === "quoted" ? [`> ${mark}`, `> ${m2}`, `> ${mark}`] : inner === "indented" ? [`${sp(7 + r.int(4))}${mark}`, `${sp(7)}${m2}`, `${sp(8)}${mark}`] : inner === "short" && mark.length > 3 ? [shortMark, m2, shortMark] : inner === "info" ? [`${mark}${ch === "`" ? "js" : " js"}`, m2] : [m2]);
    const body = [`const ${m} = 1;`, ...decoy, ""].slice(0, 2 + r.int(3) + decoy.length);
    const kind = r.pick(["plain", "plain", "list", "ordered", "quote", "quote2"]);
    const indent = sp(kind === "plain" ? r.int(4) : 0);
    const open = `${mark}${info}`;
    const lines = [open, ...body, mark];
    let text: string;
    if (kind === "plain") text = lines.map((l, i) => (i === 0 || i === lines.length - 1 ? indent + l : l)).join("\n");
    else if (kind === "list" || kind === "ordered") {
      const lead = kind === "list" ? "- " : "1. ";
      const col = lead.length;
      const bodyAt = r.pick([0, col]);
      text = lines.map((l, i) => (i === 0 ? lead + l : i === lines.length - 1 ? sp(r.pick([0, col])) + l : sp(bodyAt) + l)).join("\n");
    } else {
      const q = kind === "quote" ? "> " : "> > ";
      text = lines.map((l) => q + l).join("\n");
    }
    return { text, prose: [], code: [m, m2] };
  };

  const parts: Array<() => Part> = [
    () => {
      const a = pm();
      const b = pm();
      return { text: `Some ${a} words here and then more ${b} words.`, prose: [a, b], code: [] };
    },
    () => {
      const a = pm();
      return { text: `## A heading about ${a}`, prose: [a], code: [] };
    },
    () => {
      const a = pm();
      const b = pm();
      return { text: r.pick([`- first ${a}\n- second ${b}`, `1. first ${a}\n2. second ${b}`]), prose: [a, b], code: [] };
    },
    () => {
      const a = pm();
      return { text: r.pick([`> quoted ${a}`, `> > deeper ${a}`]), prose: [a], code: [] };
    },
    fence,
    fence,
    () => {
      // After a paragraph, so that no list above could be what the four spaces continue.
      const a = pm();
      const m = cm();
      const m2 = cm();
      return { text: `Then ${a}:\n\n${sp(4)}run ${m}\n${sp(4)}and ${m2}`, prose: [a], code: [m, m2] };
    },
    () => {
      const a = pm();
      const m = cm();
      return { text: `## Step ${a}\n${sp(4 + r.int(3))}run ${m}`, prose: [a], code: [m] };
    },
    () => {
      const a = pm();
      const m = cm();
      return { text: `- Run ${a}:\n${sp(6)}run ${m}`, prose: [a], code: [m] };
    },
    () => {
      // A fence that opens after words on its line (or after a bullet, a task box, a letter), its closer ahead.
      const a = pm();
      const m = cm();
      const m2 = cm();
      const lead = r.pick([`Here ${a} it is:`, `**Fix ${a}:**`, `Run ${a}:`, "- [ ]", "•", "a.", "1)"]);
      const said = lead.includes(a);
      const info = r.pick(["", "ts", "bash"]);
      return { text: `${lead} ${F3}${info}\nconst ${m} = 1;\nfoo(${m2});\n${F3}`, prose: said ? [a] : [], code: [m, m2] };
    },
  ];
  const picked: Part[] = [];
  const count = 3 + r.int(6);
  for (let i = 0; i < count; i++) picked.push(r.pick(parts)());
  // A blank line always separates parts.
  return { doc: picked.map((p) => p.text).join("\n\n"), prose: picked.flatMap((p) => p.prose), code: picked.flatMap((p) => p.code) };
}

describe("speakableText over random documents", () => {
  test("no code marker is ever said, and every prose marker is", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 1500; seed++) {
      const { doc, prose, code } = make(seed);
      const said = speakableText(doc);
      const leaked = code.filter((m) => said.includes(m));
      const lost = prose.filter((m) => !said.includes(m));
      if (leaked.length || lost.length) failures.push(`seed ${seed}: leaked ${leaked.join(",")} lost ${lost.join(",")}\n${doc}\n---\n${said}`);
      if (failures.length >= 3) break;
    }
    expect(failures.join("\n=====\n")).toBe("");
  });

  test("the generator makes the shapes it claims to", () => {
    const docs = Array.from({ length: 1500 }, (_, i) => make(i + 1).doc).join("\n\n#####\n\n");
    expect(docs).toMatch(/^- ```/m); // a fence on a list line
    expect(docs).toMatch(/^1\. ~~~/m);
    expect(docs).toMatch(/^> > ```/m); // in a nested quote
    expect(docs).toMatch(/^ {4,}```$/m); // an indented mark inside a fence
    expect(docs).toMatch(/^> ```$/m);
    expect(docs).toMatch(/^## Step \w+\n {4,}run/m); // indented code under a heading
    expect(docs).toMatch(/^- Run \w+:\n {6}run/m); // under a list item
    expect(docs.split("\n").some((l) => /^const /.test(l))).toBe(true); // a body at column 0
    expect(docs).toMatch(/^Here \w+ it is: ```/m); // a fence after words
    expect(docs).toMatch(/^\*\*Fix \w+:\*\* ```/m);
    expect(docs).toMatch(/^- \[ \] ```/m);
    expect(docs).toMatch(/^• ```/m);
    expect(docs).toMatch(/^a\. ```/m);
  });
});
