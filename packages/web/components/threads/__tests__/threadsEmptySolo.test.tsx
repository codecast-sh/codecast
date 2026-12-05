// ct-106057: on Threads, the All view's empty state for someone with nothing
// yet (no other members, Sessions switch off) showed only a sentence about
// threads other people start, with no action. The empty page must offer a way
// forward — turning on Sessions, inviting someone, or similar — not just copy.
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThreadsEmpty } from "../ThreadsEmpty";

// Hand the component every callback it may ask for, whatever the fix names it.
const noop = () => {};
const known: Record<string, unknown> = { chip: "all", sessionsOn: false, caughtUp: false, onNewMessage: noop };
const props = new Proxy(known, {
  get(target, key) {
    if (typeof key === "string" && !(key in target) && /^on[A-Z]/.test(key)) return noop;
    return target[key as string];
  },
}) as Parameters<typeof ThreadsEmpty>[0];

function Harness() {
  return ThreadsEmpty(props);
}

describe("Threads empty state under All with Sessions off", () => {
  test("offers an action, not only a sentence", () => {
    const html = renderToStaticMarkup(createElement(Harness));
    expect(html).toContain("No threads yet");
    const actionable = /<button\b|<a\b[^>]*href=/.test(html);
    expect(actionable).toBe(true);
  });
});
