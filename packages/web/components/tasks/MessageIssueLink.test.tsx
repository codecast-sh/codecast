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
const shown = (inner: string) => inner.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "");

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
});
