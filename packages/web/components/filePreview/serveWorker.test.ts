// The worker side of a preview answers one request and then closes itself: a worker left open holds its memory (a parsed
// document's images) until the page terminates it. Run: bun test components/filePreview/serveWorker.test.ts
import { afterEach, expect, test } from "bun:test";
import { serveParse } from "./serveWorker";

type Scope = { postMessage?: unknown; close?: unknown; onmessage?: unknown };
const scope = self as unknown as Scope;
const saved = { postMessage: scope.postMessage, close: scope.close, onmessage: scope.onmessage };
afterEach(() => Object.assign(scope, saved));

function serve(parse: Parameters<typeof serveParse>[0], transfer?: Parameters<typeof serveParse>[2]) {
  const events: string[] = [];
  const posted: unknown[] = [];
  scope.postMessage = (message: unknown) => {
    events.push("post");
    posted.push(message);
  };
  scope.close = () => events.push("close");
  serveParse(parse, (e) => ({ message: String(e), code: "invalid" }), transfer);
  const ask = async () => {
    (scope.onmessage as (e: unknown) => void)({ data: { id: 7, bytes: new Uint8Array(1), name: "a.docx" } });
    for (let i = 0; i < 20 && !events.includes("close"); i++) await new Promise((done) => setTimeout(done, 5));
  };
  return { events, posted, ask };
}

test("a worker that has answered closes itself, after the answer is sent", async () => {
  const w = serve(async () => ({ blocks: [] }));
  await w.ask();
  expect(w.events).toEqual(["post", "close"]);
  expect(w.posted[0]).toMatchObject({ id: 7, ok: true });
});

test("a worker whose parse failed answers with the failure and closes itself too", async () => {
  const w = serve(async () => {
    throw new Error("broken");
  });
  await w.ask();
  expect(w.events).toEqual(["post", "close"]);
  expect(w.posted[0]).toMatchObject({ id: 7, ok: false });
});

test("an answer the browser cannot copy out is a failure to read, and the worker still closes", async () => {
  const w = serve(async () => ({}), () => {
    throw new Error("cannot transfer");
  });
  await w.ask();
  expect(w.posted[0]).toMatchObject({ id: 7, ok: false });
  expect(w.events.at(-1)).toBe("close");
});
