import { describe, expect, test } from "bun:test";
import { publishedPageSlugsIn } from "./conversationPages";

describe("publishedPageSlugsIn", () => {
  test("finds each page a text links to, first mention first, once", () => {
    const text = [
      "Published https://codecast.sh/a/firstPage123.",
      "[the board](https://codecast.sh/a/secondPage45?c=4) and **https://codecast.sh/a/firstPage123**",
      "`https://convex.codecast.sh/cli/a/servingHost9`, https://a.codecast.sh/shortHost99/",
      "manage it at https://codecast.sh/a/fragmentPg1#o=secret!",
    ].join("\n");
    expect(publishedPageSlugsIn(text)).toEqual(["firstPage123", "secondPage45", "servingHost9", "shortHost99", "fragmentPg1"]);
  });

  test("an asset inside a page, a foreign host, a placeholder or plain text is not a page", () => {
    expect(publishedPageSlugsIn("https://codecast.sh/a/dirPage1234/chart.png")).toEqual([]);
    expect(publishedPageSlugsIn("https://example.com/a/notOursPage1")).toEqual([]);
    expect(publishedPageSlugsIn("https://codecast.sh/a/<slug>")).toEqual([]);
    expect(publishedPageSlugsIn("nothing to see here")).toEqual([]);
    expect(publishedPageSlugsIn(undefined)).toEqual([]);
  });
});
