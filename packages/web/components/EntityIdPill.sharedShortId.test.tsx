// Two of the viewer's sessions share a short id. The store holds the older one;
// the server ranks the newer one first, and answers when the test says so.
import { describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { MemoryRouter } from "react-router";
import { renderToStaticMarkup } from "react-dom/server";

const HELD_OLDER = { _id: "jx7c6zkfhz63vxwbaarvcmrg9h8ca720", title: "Older session" };
const NEWER = { _id: "jx7c6zk0hz63vxwbaarvcmrg9h8ca721", short_id: "jx7c6zk", title: "Newer session", status: "active", is_own: true };
let answer: any;

const fakeQuery = (fn: unknown, args: any) =>
  args !== "skip" && getFunctionName(fn as any) === "conversations:webGet" ? answer : undefined;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: fakeQuery, useQueries: () => ({}), useMutation: () => async () => undefined }));
const noThrow = await import("../hooks/useQueryNoThrow");
mock.module("../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: (fn: unknown, args: any) => ({ data: fakeQuery(fn, args), error: undefined, retry: () => {} }) }));
mock.module("next/link", () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));

const { useInboxStore } = await import("../store/inboxStore");
useInboxStore.setState({ sessions: { [HELD_OLDER._id]: HELD_OLDER } } as any);
const { EntityIdPill } = await import("./EntityIdPill");

const render = () => renderToStaticMarkup(<MemoryRouter><EntityIdPill shortId="jx7c6zk" /></MemoryRouter>);

describe("a session named by a short id another session shares", () => {
  test("the pill shows the held title at once, and leads to the short id until the server names the session", () => {
    answer = undefined;
    const pending = render();
    expect(pending).toContain("Older session");
    // A click now must not open the held session: the server may mean the other.
    expect(pending).toContain('href="/conversation/jx7c6zk"');
    expect(pending).not.toContain(HELD_OLDER._id);

    answer = NEWER;
    const answered = render();
    expect(answered).toContain("Newer session");
    expect(answered).not.toContain("Older session");
    expect(answered).toContain(`href="/conversation/${NEWER._id}"`);
  });
});
