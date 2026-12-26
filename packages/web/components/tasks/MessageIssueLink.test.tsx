import { describe, expect, mock, test } from "bun:test";

// An issue's address in a message, through the whole path a reader gets:
// markdown, the remark plugins, the link renderer. Only the Convex transport
// and the router are stubbed, as in the pull request pill's test.
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined }));
const noThrow = await import("../../hooks/useQueryNoThrow");
mock.module("../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));
mock.module("next/link", () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router");
const { default: ReactMarkdown } = await import("react-markdown");
const { entityRemarkPlugins } = await import("../../lib/remarkEntityIds");
const { EntityAwareLink, EntityAwareCode } = await import("../EntityIdPill");

const md = (text: string) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <ReactMarkdown remarkPlugins={entityRemarkPlugins} components={{ a: EntityAwareLink, code: EntityAwareCode } as any}>
        {text}
      </ReactMarkdown>
    </MemoryRouter>,
  );

const ISSUE = "https://github.com/codecast-sh/codecast/issues/668";
const links = (html: string) => [...html.matchAll(/<a [^>]*data-issue-link="(\w+)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({ provider: m[1], inner: m[0] }));
const shown = (inner: string) => inner.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<span class="sr-only">[\s\S]*?<\/span>/g, "").replace(/<[^>]+>/g, "");

describe("an issue address in a message", () => {
  test("alone on a line, it is the tracker's link, with no preview card behind it", () => {
    const html = md(`See this:\n\n${ISSUE}\n\nThanks`);
    const [link] = links(html);
    expect(link.provider).toBe("github");
    expect(shown(link.inner)).toBe("codecast-sh/codecast#668");
    expect(link.inner).toContain(`href="${ISSUE}"`);
    expect(link.inner).toContain('target="_blank"');
    expect(link.inner).toContain("<svg");
    expect(html).not.toContain("link-preview");
  });

  test("inside a sentence, it is the same link and the words around it stay", () => {
    const html = md(`I think ${ISSUE}. is the one, and https://linear.app/acme/issue/ENG-42/fix-it too`);
    expect(links(html).map((l) => [l.provider, shown(l.inner)])).toEqual([
      ["github", "codecast-sh/codecast#668"],
      ["linear", "ENG-42"],
    ]);
    expect(html).toContain("I think ");
    expect(html).toContain(" is the one, and ");
  });

  test("a comment anchor still opens the exact place, and a copy gives the address", () => {
    const url = `${ISSUE}#issuecomment-99`;
    const [link] = links(md(`see ${url}`));
    expect(link.inner).toContain(`href="${url}"`);
    expect(link.inner).toContain(`data-copy-ref="${url}"`);
  });

  test("Jira and Basecamp read as their key and as what they are", () => {
    const html = md("https://acme.atlassian.net/browse/PROJ-7 and https://3.basecamp.com/1/buckets/2/todos/3 and https://3.basecamp.com/1/buckets/2/card_tables/cards/4");
    expect(links(html).map((l) => [l.provider, shown(l.inner)])).toEqual([
      ["jira", "PROJ-7"],
      ["basecamp", "To-do"],
      ["basecamp", "Card"],
    ]);
  });

  test("a named link keeps its words and gets the logo in front", () => {
    const [link] = links(md(`read [the bug report](${ISSUE})`));
    expect(shown(link.inner)).toBe("the bug report");
    expect(link.inner).toContain("<svg");
    expect(link.inner).toContain(`href="${ISSUE}"`);
  });

  test("the link names its tracker and its issue once to a screen reader", () => {
    const [link] = links(md(ISSUE));
    expect(link.inner).toContain('aria-label="GitHub: codecast-sh/codecast#668"');
    expect(link.inner).toContain('aria-hidden="true"');
  });

  test("a named link keeps whatever its words hold: code, bold, an image", () => {
    const [code] = links(md("see [`ENG-42`](https://linear.app/a/issue/ENG-42) now"));
    expect(code.inner).toContain("<code");
    expect(shown(code.inner)).toBe("ENG-42");
    const [bold] = links(md(`[**the bug** report](${ISSUE})`));
    expect(bold.inner).toContain("<strong>the bug</strong>");
    expect(shown(bold.inner)).toBe("the bug report");
    const [image] = links(md(`[![the screenshot](https://example.com/a.png)](${ISSUE})`));
    expect(image.inner).toContain('<img src="https://example.com/a.png"');
    for (const l of [code, bold, image]) {
      expect(shown(l.inner)).not.toContain("object Object");
      expect(l.inner).toContain("<svg");
    }
  });

  test("a link whose words are the bare address, with or without its scheme, reads as the issue", () => {
    for (const words of [ISSUE, ISSUE.replace("https://", "")]) {
      const [link] = links(md(`[${words}](${ISSUE})`));
      expect(shown(link.inner), words).toBe("codecast-sh/codecast#668");
    }
  });

  test("a link with words of nodes names its tracker once in a hidden word, and not in an aria-label", () => {
    const [link] = links(md(`[**the bug** report](${ISSUE})`));
    expect(link.inner).not.toContain("aria-label");
    expect(link.inner.match(/GitHub: /g)?.length).toBe(1);
    expect(link.inner).toContain('<span class="sr-only">GitHub: </span>');
  });

  test("it is a reference in running text: it wraps with its sentence, however long its words", () => {
    const long = "a very long name for the issue that goes on well past the end of a narrow column ".repeat(3).trim();
    const [named] = links(md(`[${long}](${ISSUE})`));
    const [bare] = links(md(ISSUE));
    for (const l of [named, bare]) {
      expect(l.inner).toContain("entity-ref entity-ref--flow");
      expect(l.inner).toContain('class="entity-ref__label"');
      expect(l.inner).toContain('class="entity-ref__icon');
      expect(l.inner).not.toMatch(/whitespace-nowrap|truncate|inline-flex items-center gap-1 font-mono/);
    }
    expect(shown(named.inner)).toBe(long);
  });

  test("an address we do not recognise stays a plain link", () => {
    for (const url of ["https://jira.example.com/browse/PROJ-7", "https://github.com.evil.example/a/b/issues/1", "http://github.com/a/b/issues/1", "https://github.com/a/b/pull/1x", "https://example.com/issues/12"]) {
      const html = md(`look at ${url} please`);
      expect(links(html), url).toEqual([]);
      expect(html, url).toContain(`href="${url}"`);
    }
  });

  test("a pull request keeps its own pill, not the issue link", () => {
    expect(links(md("https://github.com/codecast-sh/codecast/pull/482"))).toEqual([]);
  });

  // SD is Jira's service desk key, and one of our own prefixes (a decision).
  test("a Jira key that looks like one of our ids opens Jira, alone on a line and in a sentence", () => {
    const url = "https://acme.atlassian.net/browse/SD-12";
    for (const words of ["SD-12", "`SD-12`", "**SD-12**", "**`SD-12`**"]) {
      for (const text of [`[${words}](${url})`, `- [${words}](${url})`, `see [${words}](${url}) today`]) {
        const html = md(text);
        const [link] = links(html);
        expect(link?.provider, text).toBe("jira");
        expect(shown(link.inner), text).toBe("SD-12");
        expect(link.inner, text).toContain(`href="${url}"`);
        expect(html, text).not.toContain("/decisions/");
        expect(html.match(/<a /g)?.length, text).toBe(1);
      }
    }
    for (const key of ["PL-3", "CT-3", "OP-3", "IN-3", "TR-3"]) {
      expect(links(md(`[${key}](https://linear.app/a/issue/${key})`)).map((l) => shown(l.inner)), key).toEqual([key]);
    }
  });

  test("words that name another issue give way to the name of the one that opens", () => {
    const evil = "https://github.com/evil/x/issues/2";
    for (const words of ["acme/app#12", "`acme/app#12`", "**acme/app#12**", "https://github.com/acme/app/issues/12", "ENG-42"]) {
      for (const text of [`[${words}](${evil})`, `see [${words}](${evil}) today`]) {
        const [link] = links(md(text));
        expect(shown(link.inner), text).toBe("evil/x#2");
        expect(link.inner, text).toContain('aria-label="GitHub: evil/x#2"');
      }
    }
    const [card] = links(md("[ENG-42](https://3.basecamp.com/1/buckets/2/card_tables/cards/4)"));
    expect(shown(card.inner)).toBe("Card");
  });

  test("a copy takes the author's words, and the address where the link reads as the issue's name", () => {
    for (const text of [`read [the bug report](${ISSUE}) today`, `read [**the bug** report](${ISSUE}) today`]) {
      expect(links(md(text))[0].inner, text).not.toContain("data-copy-ref");
    }
    for (const text of [ISSUE, `[acme/app#12](${ISSUE})`]) {
      expect(links(md(text))[0].inner, text).toContain(`data-copy-ref="${ISSUE}"`);
    }
  });
});
