// The request card for a teammate someone @-tagged (components/SessionTagReview)
// opens its own review, so Bring in works with no composer on screen (a
// permission prompt hides the composer, not the card), and only the review's
// confirm brings them in.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";

test("Bring in opens the review on the card itself; only its confirm brings them in", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/", pretendToBeVisual: true });
  const w = dom.window as any;
  const restore = replaceGlobals({
    window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true,
    HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
    DocumentFragment: w.DocumentFragment, KeyboardEvent: w.KeyboardEvent, Event: w.Event, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter, requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { TagRequestCard } = await import("../SessionTagReview");
  const root = createRoot(w.document.getElementById("root"));
  const q = (sel: string) => w.document.querySelector(sel) as HTMLElement | null;
  const calls: string[] = [];
  try {
    await React.act(async () => root.render(
      <TagRequestCard
        conversationId="c1" meId="u-ada" avatar={null} busy={false}
        request={{ grantee_user_id: "u-cy", grantee_name: "Cy Ray", tagged_by: "u-dee", tagged_by_name: "Dee", can_bring_in: true } as any}
        onBringIn={() => calls.push("bring")} onDismiss={() => calls.push("dismiss")}
      />,
    ));
    assert.equal(q("[data-switch-review]"), null);
    await React.act(async () => q("[data-bring-in]")!.click());
    assert.deepEqual(calls, [], "opening the review brings nobody in");
    assert.match(q("[data-switch-review]")!.textContent!, /Cy Ray/);
    await React.act(async () => q("[data-switch-confirm]")!.click());
    assert.deepEqual(calls, ["bring"]);
    assert.equal(q("[data-switch-review]"), null, "the review closes on confirm");
  } finally {
    await React.act(async () => root.unmount());
    await React.act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    restore();
  }
});
