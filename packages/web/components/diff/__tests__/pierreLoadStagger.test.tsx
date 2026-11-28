// ct-102926: when the diff renderer finishes loading, every mounted diff
// switched from plain text to Pierre in one synchronous commit, freezing the
// page (a 649 ms frame on a conversation with diffs). This mounts 20 diffs
// against the real loader (the preload stands it in) and records which of
// them switched inside the same synchronous block: at most 3 may, and all 20
// must still finish.
import { afterAll, expect, test } from "bun:test";
import { useLayoutEffect } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: false,
});
const { createRoot } = await import("react-dom/client");
// The query gives a fresh copy of the real module, past the preload's mock.
const { useDiffRenderer } = await import("../pierre.ts?real-loader");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const DIFFS = 20;
const MAX_PER_COMMIT = 3;

// Layout effects of one commit run in one synchronous stack with no microtask
// between them, so flips that share a token switched in the same block.
let token: number | null = null;
let nextToken = 0;
const sawPlain = new Set<number>();
const flips: Array<{ id: number; block: number }> = [];
function blockToken(): number {
  if (token === null) {
    token = nextToken++;
    queueMicrotask(() => { token = null; });
  }
  return token;
}

function Probe({ id }: { id: number }) {
  const renderer = useDiffRenderer(`file${id}.ts`, "typescript");
  const ready = renderer !== null;
  if (!ready) sawPlain.add(id);
  useLayoutEffect(() => {
    if (ready) flips.push({ id, block: blockToken() });
  }, [ready]);
  return <div>{ready ? "pierre" : "plain"}</div>;
}

test("diffs upgrade to Pierre a few per commit once the renderer loads, and every one finishes", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  root.render(<>{Array.from({ length: DIFFS }, (_, i) => <Probe key={i} id={i} />)}</>);

  const deadline = Date.now() + 15000;
  while (flips.length < DIFFS && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));

  const perBlock = new Map<number, number>();
  for (const f of flips) perBlock.set(f.block, (perBlock.get(f.block) ?? 0) + 1);
  const largest = Math.max(0, ...perBlock.values());

  root.unmount();
  host.remove();

  // The real loader ran: every diff drew plain text while it loaded.
  expect(sawPlain.size).toBe(DIFFS);
  expect(new Set(flips.map((f) => f.id)).size).toBe(DIFFS);
  expect(largest).toBeLessThanOrEqual(MAX_PER_COMMIT);
}, 30000);
