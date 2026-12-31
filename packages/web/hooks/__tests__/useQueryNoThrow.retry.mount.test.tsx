// retry() where one query has several holders. Convex keeps one subscription, and the error with it, while anyone still
// holds it, so asking again works only when every holder lets go in the same commit. The transport here does the same.
// Run: cd packages/web && bun test --isolate hooks/__tests__/useQueryNoThrow.retry.mount.test.tsx
import { expect, mock, test } from "bun:test";
import { installDom } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/");
const React = await import("react");
const { act } = React as any;
const { makeFunctionReference } = await import("convex/server");

const held = new Map<string, { holders: number; value: unknown }>();
let answer: (key: string) => unknown = () => undefined;
const nameOf = (queries: Record<string, any>) => (queries.value ? String(queries.value.args.of) : null);
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQueries: (queries: Record<string, any>) => {
    const key = nameOf(queries);
    if (key && !held.has(key)) held.set(key, { holders: 0, value: answer(key) });
    React.useEffect(() => {
      if (!key) return;
      const at = held.get(key)!;
      at.holders++;
      return () => { if (!--at.holders) held.delete(key); };
    }, [key]);
    return key ? { value: held.get(key)!.value } : {};
  },
}));
const { retryFailedQueries, useQueryNoThrow } = await import("../useQueryNoThrow");

const Q = makeFunctionReference<"query">("things:list");
const presses = new Map<string, () => void>();
function Reads({ id, of }: { id: string; of: string }) {
  const { data, error, retry } = useQueryNoThrow(Q, { of } as any);
  presses.set(id, retry);
  return <i data-id={id}>{error ? "failed" : data ? String(data) : "loading"}</i>;
}

test("one holder's retry asks again for every holder of that query, and only that one; the page's asks for all that failed", async () => {
  answer = () => new Error("down");
  const page = await mountSurface(<><Reads id="a" of="x" /><Reads id="b" of="x" /><Reads id="c" of="y" /></>);
  const said = () => [...page.container.querySelectorAll("i")].map((n) => n.textContent);
  expect(said()).toEqual(["failed", "failed", "failed"]);
  answer = (key) => `${key} answered`;
  await act(async () => presses.get("a")!());
  expect(said()).toEqual(["x answered", "x answered", "failed"]);
  await act(async () => retryFailedQueries());
  expect(said()).toEqual(["x answered", "x answered", "y answered"]);
  await page.unmount();
});
