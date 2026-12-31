import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { diffPlanRounds } from "../planRoundDiff";

// "No changes" must mean that the page draws the two rounds the same. So the comparison is held against the renderer itself: every
// two of these texts are compared, and they are the same exactly when their HTML is.

const TAIL = "\n\n[r]: https://a.example\n\n[s]: https://b.example\n\n[^1]: one [a](u)\n\n[^2]: two[^1]\n\n[^3]: loop[^3]";
/** Each group says the same words, so nothing but the drawing can tell its texts apart. */
const GROUPS: Record<string, string[]> = {
  emphasis: ["a b c", "**a** b c", "a **b** c", "**a b** c", "**a** **b** c", "a *b* c", "a _b_ c", "a ***b*** c", "a **_b_** c", "a `b` c", "a ~~b~~ c", "**a** b **c**", "a\nb c", "a b\nc", "\\a b c".replace("\\", "")],
  breaks: ["a b c d", "a\\\nb c d", "a  \nb c d", "a b c\\\nd", "a\\\nb c\\\nd"],
  links: ["here and here", "[here](u) and here", "here and [here](u)", "[here](v) and here", "[here](u 'T') and here", "[here][r] and here", "[here](https://a.example) and here", "[here][s] and here", "[here and](u) here"],
  images: ["a b", "![i](u) a b", "a ![i](u) b", "a b ![i](u)", "a ![j](u) b", "a ![i](v) b", "a ![i][r] b", "a [![i](u)](v) b", "a **![i](u)** b"],
  lists: ["- a\n- b\n- c", "* a\n* b\n* c", "- a\n  - b\n- c", "- a\n  - b\n  - c", "- a\n  - b\n    - c", "- a\n  1. b\n  2. c", "- a\n- b\n  - c", "1. a\n2. b\n3. c", "1) a\n2) b\n3) c", "2. a\n3. b\n4. c", "- [ ] a\n- b\n- c", "- [x] a\n- b\n- c", "- a\n- [x] b\n- c", "- a\n  - [ ] b\n  - c", "- a\n  - b\n  - [ ] c"],
  quotes: ["> a b", "> a\n> b", "> a\n>\n> b", "> # a\n>\n> b", "> - a\n> - b", "> > a\n>\n> b", "> a\n>\n> > b", "> **a** b", "> ```\n> a b\n> ```", "> ```sh\n> a b\n> ```", "> `a b`"],
  code: ["- do\n\n  ```py\n  if x:\n      a()\n      b()\n  ```", "- do\n\n  ```py\n  if x:\n      a()\n  b()\n  ```", "- do\n\n  ```py\n  if x: a()\n      b()\n  ```", "- do\n\n  ```sh\n  if x:\n      a()\n      b()\n  ```", "- do\n\n  ~~~py\n  if x:\n      a()\n      b()\n  ~~~"],
  tables: ["| a | b |\n| - | - |\n| c | d |", "|a|b|\n|---|:--|\n|c|d|", "|a|b|\n|---|---|\n|c|d|", "| a | b |\n| - | - |\n| **c** | d |", "| a | b |\n| - | - |\n| c | **d** |", "| a | b |\n| -: | - |\n| c | d |"],
  html: ["<!-- x -->\n\na\n\nb", "a\n\n<!-- x -->\n\nb", "a\n\nb\n\n<!-- x -->", "<!-- x -->\n\n---", "---\n\n<!-- x -->"],
  footnotes: ["x[^1] y", "x[^2] y", "x[^3] y", "x **[^1]** y"],
};

/** What the renderer draws, less what no reader sees: space between tags, the paragraph a loose item wraps its words in, and which of two marks on the same words is the outer one. */
function drawn(md: string): string {
  const kept: string[] = [];
  return renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkGfm]}>{md + TAIL}</ReactMarkdown>)
    .replace(/<pre>[\s\S]*?<\/pre>/g, (m) => `\u0000${kept.push(m) - 1}\u0000`)
    .replace(/\s+/g, " ").replace(/> </g, "><")
    .replace(/<strong><em>(.*?)<\/em><\/strong>/g, "<em><strong>$1</strong></em>")
    .replace(/<\/strong> ?<strong>/g, " ")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

describe("two rounds are the same exactly when the page draws them the same", () => {
  for (const [name, texts] of Object.entries(GROUPS)) {
    test(name, () => {
      const wrong: string[] = [];
      let same = 0;
      for (const a of texts) for (const b of texts) {
        if (a === b) continue;
        const { diff } = diffPlanRounds(a + TAIL, b + TAIL);
        const alike = drawn(a) === drawn(b);
        if (alike) same++;
        if (diff.same !== alike) wrong.push(`${JSON.stringify(a)} against ${JSON.stringify(b)}: ${diff.same ? "no change found, and the page differs" : "a change found, and the page is the same"}`);
        for (const u of diff.units) if (u.mark === "changed" && !u.labels?.length && !u.words?.length) wrong.push(`${JSON.stringify(a)} against ${JSON.stringify(b)}: a changed block that does not say how`);
      }
      expect(wrong).toEqual([]);
      if (name === "emphasis" || name === "lists") expect(same).toBeGreaterThan(0);
    });
  }
});
