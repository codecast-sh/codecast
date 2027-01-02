// A thread is loading until its page is in the STORE: the query answers a
// render earlier, and a reader told "loaded" then holds only what was cached.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const [A, B] = ["a".repeat(32), "b".repeat(32)];
const answers: Record<string, any> = {};
const landed: string[] = [];
const realQuery = await import("../useQueryNoThrow");
mock.module("../useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: (_fn: unknown, args: any) => ({ data: args === "skip" ? undefined : answers[args.root_id] }),
}));
const realConvex = await import("convex/react");
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => ({}) }));
const realIngest = await import("../../lib/ingestChatPage");
mock.module("../../lib/ingestChatPage", () => ({ ...realIngest, ingestChatPage: (data: any) => { landed.push(data.id); return []; } }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { useThreadSync } = await import("../useChatSync");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("a thread is loading until its page has been stored, and again on the next thread", async () => {
  const seen: Array<[loading: boolean, stored: boolean]> = [];
  function Probe({ id }: { id?: string }) {
    seen.push([useThreadSync(id).loading, !id || landed.includes(id)]);
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (id?: string) => act(async () => root.render(<Probe id={id} />));
  try {
    await render(A);
    expect(seen.at(-1)).toEqual([true, false]);
    answers[A] = { id: A };
    await render(A);
    expect(seen.at(-1)).toEqual([false, true]);
    answers[B] = { id: B };
    await render(B);
    expect(seen.at(-1)).toEqual([false, true]);
    expect(seen.filter(([loading, stored]) => !loading && !stored)).toEqual([]);

    // Closed, then opened again before the server answers.
    await render(undefined);
    expect(seen.at(-1)![0]).toBe(false);
    delete answers[B];
    seen.length = 0;
    await render(B);
    expect(seen.every(([loading]) => loading)).toBe(true);
    answers[B] = { id: B };
    await render(B);
    expect(seen.at(-1)![0]).toBe(false);
  } finally { await act(async () => root.unmount()); }
});
