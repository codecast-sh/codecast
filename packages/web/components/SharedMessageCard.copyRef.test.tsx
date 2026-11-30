import { describe, expect, mock, test } from "bun:test";

// A message link renders as a pill (in a sentence) or a card (alone on a
// line) showing the message's lead line. A copy must take the link, not that
// line (lib/copyRefs), so each carries the link as data-copy-ref.

const CONV = "jx7f7zva7zntrk5vxxctattf4x8k2vhz";
const MSG = "k178ws39re0gh58b0g5qfh7kxx8k3ptf";
const URL = `https://codecast.sh/conversation/${CONV}#msg-${MSG}`;
const LEAD = "let's test this flow: what if cam pasted in this?";

const { getFunctionName } = await import("convex/server");

function fakeQuery(fn: unknown, args: any) {
  if (args === "skip") return undefined;
  if (getFunctionName(fn as any) === "messages:webGet" && args?.id === MSG) {
    return {
      message: { _id: MSG, role: "user", content: LEAD, timestamp: Date.now() },
      conversation: { _id: CONV, title: "Cam's book", agent_type: "claude_code" },
      user: { name: "Jason" },
    };
  }
  return undefined;
}

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: fakeQuery,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
}));
const noThrow = await import("../hooks/useQueryNoThrow");
mock.module("../hooks/useQueryNoThrow", () => ({
  ...noThrow,
  useQueryNoThrow: (fn: unknown, args: any) => ({ data: fakeQuery(fn, args) }),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router");
const { default: ReactMarkdown } = await import("react-markdown");
const { entityRemarkPlugins } = await import("../lib/remarkEntityIds");
const { remarkEntityCards } = await import("../lib/remarkEntityCards");
const PLUGINS = [...entityRemarkPlugins, remarkEntityCards] as any[];
const { EntityAwareLink, EntityAwareCode } = await import("./EntityIdPill");

function render(markdown: string): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ReactMarkdown remarkPlugins={PLUGINS} components={{ a: EntityAwareLink, code: EntityAwareCode } as any}>
        {markdown}
      </ReactMarkdown>
    </MemoryRouter>,
  );
}

describe("a message link copies as its link", () => {
  test("the pill in a sentence", () => {
    const html = render(`see ${URL} now`);
    expect(html).toContain("test this flow");
    expect(html).toContain(`data-copy-ref="${URL}"`);
  });

  test("the card alone on a line", () => {
    const html = render(`${URL}\n`);
    expect(html).toContain('class="entity-card');
    expect(html).toContain(`data-copy-ref="${URL}"`);
  });
});
