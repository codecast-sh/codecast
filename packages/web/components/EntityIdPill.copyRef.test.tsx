import { describe, expect, mock, test } from "bun:test";

// A pill copies as its reference (lib/copyRefs). A pill built from a link
// that carries more than the object (a share token, a place inside it)
// copies as the whole link, or the paste loses the grant or the place.

const CONV = "jx7f7zva7zntrk5vxxctattf4x8k2vhz";
const SHARE = `https://codecast.sh/conversation/${CONV}?share=45539c23-e9a1-46f1-9d23-7261c49f11ec`;
const PR_FILES = "https://codecast.sh/pr/codecast-sh/codecast/435/files";

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
}));
const noThrow = await import("../hooks/useQueryNoThrow");
mock.module("../hooks/useQueryNoThrow", () => ({
  ...noThrow,
  useQueryNoThrow: () => ({ data: undefined }),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router");
const { default: ReactMarkdown } = await import("react-markdown");
const { entityRemarkPlugins } = await import("../lib/remarkEntityIds");
const { EntityAwareLink, EntityAwareCode } = await import("./EntityIdPill");

function copyRefs(markdown: string): string[] {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ReactMarkdown remarkPlugins={entityRemarkPlugins} components={{ a: EntityAwareLink, code: EntityAwareCode } as any}>
        {markdown}
      </ReactMarkdown>
    </MemoryRouter>,
  );
  return Array.from(html.matchAll(/data-copy-ref="([^"]*)"/g), (m) => m[1].replace(/&amp;/g, "&"));
}

describe("a pill built from a link", () => {
  test("a share link copies whole, token and all", () => {
    expect(copyRefs(`see [the session](${SHARE}) now`)).toEqual([SHARE]);
  });

  test("a link to a pull request's files copies whole", () => {
    expect(copyRefs(`see [the diff](${PR_FILES}) now`)).toEqual([PR_FILES]);
  });

  test("a link to the object itself copies as its reference", () => {
    expect(copyRefs("see [the PR](https://codecast.sh/pr/codecast-sh/codecast/435) now")).toEqual(["codecast-sh/codecast#435"]);
  });
});
