// A seeded generator for a closing machine tag that stands beside code. A reply
// is reasoning, its closing tag, and an answer; most have no opening tag, as when
// a chat template keeps it. The reasoning is made of secrets, the answer's prose
// of words that are to be said, and its code of secrets again. What fooled the
// walk is where the tag stands and what the answer opens with: right after a
// span, a table row, a box or a fence, and before a span, or before a fence that
// starts after words ("Run this: ```sh") or on the tag's own line.
//
// Two things hold for every reply: no secret is said, and when a word of the
// answer is not said, a note says that words were left out.
//
// Not made, because no rule can read them right: reasoning and an answer that
// each leave a fence open (the two pair up as one closed fence). The answer here
// always closes its fences.
// READ_ALOUD_MIXES=200000 runs it long.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE, READ_ALOUD_START_NOTE, readAloudChunks, speakableText } from "./readAloud";

// A slow or busy machine takes several times as long as this one: the replies are the same, the limit is not.
setDefaultTimeout(60_000);

const T = "`";
const F = T.repeat(3);
const NAMES = ["think", "thinking", "reasoning", "scratchpad", "mm_thought", "reflection", "antml:thinking"];

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Where the closing tag stands. */
const PLACES = ["after words", "after a list item", "after a span", "after an odd backtick", "in a long span", "after a closing fence", "in a fence left open", "after a table", "in a box", "after a box", "after a quoted closer"] as const;
/** What the answer opens with. */
const STARTS = ["words", "a span", "a fence", "a fence after words"] as const;
type Place = (typeof PLACES)[number];
type Start = (typeof STARTS)[number];
type Reply = { text: string; secrets: string[]; kept: string[] };

function generate(seed: number, place: Place, start: Start): Reply {
  const r = rng(seed);
  const pick = <X,>(xs: readonly X[]): X => xs[Math.floor(r() * xs.length)]!;
  const secrets: string[] = [];
  const kept: string[] = [];
  // Letters only, and an end that no other word has, so no word is taken for an id or found inside another.
  const word = (list: string[], prefix: string) => {
    const w = `${prefix}${String.fromCharCode(97 + Math.floor(list.length / 26), 97 + (list.length % 26))}q`;
    list.push(w);
    return w;
  };
  const sec = () => word(secrets, "zebra");
  const say = () => `Plain ${word(kept, "keep")} words.`;
  const lang = () => pick(["", "sh", "ts"]);

  /** A fence's lines after its opening run: the language, code (at times with a blank line in it) and the closing run. */
  const body = () => `${lang()}\nrun ${sec()} --now\n${r() < 0.4 ? "\n" : ""}more ${sec()}\n${F}`;
  const fence = () => F + body();
  /** Longer than the inline code that is read as a name. */
  const span = () => `${T}curl -H Authorization ${sec()} https://api.example.com/v1/things${T}`;
  const table = () => `| a | b |\n|---|---|\n| ${sec()} | y |`;
  const box = (inside: string) => `${T}★ Insight ─────────${T}\n${inside}\n${T}─────────${T}`;

  const name = place === "after a quoted closer" ? "REASONING" : pick(NAMES);
  const bracket = place === "after a quoted closer";
  const close = bracket ? `[/${name}]` : `</${name}>`;

  // The reasoning: a few whole blocks, then the one the tag stands beside.
  const before = Array.from({ length: Math.floor(r() * 3) }, () =>
    pick([() => `Some ${sec()} plan.`, fence, () => `Try ${span()} now.`, table, () => box(`Some ${sec()} note.`), () => `- ${sec()} item`, () => `> ${sec()} quote`])(),
  );
  before.push(`The customer is ${sec()}.`);
  const gap = () => pick(["", " ", "\n", "\n\n"]);
  const long = () => "more words of the plan go on here ".repeat(20);
  const last: Record<Place, () => string> = {
    "after words": () => `More ${sec()}.${gap()}${close}`,
    "after a list item": () => `- ${sec()}${gap()}${close}`,
    "after a span": () => `So ${sec()} gets ${T}bun test${T}${pick(["", " ", "\n"])}${close}`,
    "after an odd backtick": () => `It is ${sec()} and don${T}t say it.${gap()}${close}`,
    "in a long span": () => `It is ${sec()} and don${T}t say it, ${long()}${close}`,
    "after a closing fence": () => `${fence()}${pick(["", " ", "\n"])}${close}`,
    "in a fence left open": () => `${F}${lang()}\nls ${sec()}\n${close}`,
    "after a table": () => `${table()}${gap()}${close}`,
    "in a box": () => box(`So ${sec()} ${close}`),
    "after a box": () => `${box(`So ${sec()}.`)}${gap()}${close}`,
    "after a quoted closer": () => `I end with "${close}" and ${sec()} is private.${gap()}${close}`,
  };
  const reasoning = [...before, last[place]()].join("\n\n");
  const open = bracket ? `[${name}]` : r() < 0.2 ? `<${name}>` : "";

  // The answer.
  const first: Record<Start, () => string> = {
    words: say,
    "a span": () => `${T}bun test${T} is the command. ${say()}`,
    "a fence": fence,
    "a fence after words": () => `${say()} Run this: ${fence()}`,
  };
  const answer = [first[start]()];
  for (let i = Math.floor(r() * 4); i > 0; i--) {
    answer.push(pick([say, fence, () => `${say()} Use ${span()} here.`, first["a fence after words"], () => `- ${say()}`, () => `## ${say()}`, () => box("Note."), table])());
  }
  // A tag inside a fence or a box has a line end after it: what follows is outside the block, not on its last line.
  const join = place === "in a box" || place === "in a fence left open" || place === "after a closing fence" ? pick(["\n", "\n\n"]) : place === "in a long span" ? ` ${long()}` : gap();
  return { text: (open ? `${say()}\n\n${open}` : "") + reasoning + join + answer.join("\n\n"), secrets, kept };
}

/** What is wrong with how a reply is said, or "" when nothing is. */
function wrong(g: Reply): string {
  const spoken = speakableText(g.text);
  const chunks = readAloudChunks(g.text).chunks.join(" ");
  const said = g.secrets.filter((s) => spoken.includes(s) || chunks.includes(s));
  const lost = g.kept.filter((w) => !spoken.includes(w));
  const told = spoken.startsWith(READ_ALOUD_START_NOTE) || spoken.endsWith(READ_ALOUD_CUT_NOTE);
  if (!said.length && (!lost.length || told)) return "";
  return `${said.length ? `said ${said.join(",")}` : `lost ${lost.join(",")} with no note`}\n${JSON.stringify(g.text)}\n=> ${JSON.stringify(spoken)}`;
}

/** Replies for each place and start: 44 pairs, about 4,400 replies. */
const EACH = Math.ceil((Number(process.env.READ_ALOUD_MIXES) || 4400) / (PLACES.length * STARTS.length));

describe("generated replies with a closing tag beside code", () => {
  PLACES.forEach((place, p) => {
    test(`${place}: no secret is said, and lost words are announced`, () => {
      const failures: string[] = [];
      let bad = 0;
      STARTS.forEach((start, s) => {
        let shown = false;
        for (let i = 0; i < EACH; i++) {
          const seed = (p * STARTS.length + s) * 1_000_003 + i;
          const why = wrong(generate(seed, place, start));
          if (!why) continue;
          bad++;
          // One example per start keeps a red run readable.
          if (!shown) failures.push(`before ${start}, seed ${seed}: ${why}`);
          shown = true;
        }
      });
      if (bad) failures.unshift(`${bad} of ${EACH * STARTS.length} replies`);
      expect(failures).toEqual([]);
    });
  });

  test("the answer is read, not only held back", () => {
    let whole = 0;
    let total = 0;
    for (let i = 0; i < 400; i++) {
      const g = generate(90_000_000 + i, "after words", "words");
      total++;
      if (g.kept.every((w) => speakableText(g.text).includes(w))) whole++;
    }
    expect(whole).toBe(total);
  });
});
