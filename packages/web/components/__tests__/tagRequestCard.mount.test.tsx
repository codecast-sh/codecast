// The request card for a teammate someone @-tagged (components/SessionTagReview)
// opens its own review, so Bring in works with no composer on screen (a
// permission prompt hides the composer, not the card), and only the review's
// confirm brings them in.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";

test("someone who is not the runner sees only their own tags, waiting on the runner", async () => {
    const { waitingOnRunner } = await import("../../lib/sessionTagSend");
    // collabRequests' rows for a grantee who tagged Cy: theirs, read-only. A runner's row (can_bring_in) and an old send-access ask are not theirs to show.
    const rows = [
      { grant_id: "g1", status: "requested", grantee_user_id: "u-cy", grantee_name: "Cy Ray", tagged_by: "u-dee", can_bring_in: false, runner_name: "Ada" },
      { grant_id: "g2", status: "requested", grantee_user_id: "u-bo", tagged_by: "u-dee", can_bring_in: true },
      { grant_id: "g3", status: "requested", grantee_user_id: "u-ed" },
      { grant_id: "g4", status: "granted", grantee_user_id: "u-fy", tagged_by: "u-dee", can_bring_in: false },
    ];
    assert.deepEqual(waitingOnRunner(rows).map((r) => r.grant_id), ["g1"]);
});

test("the tagger's card names the wait and offers no Bring in or Dismiss", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/", pretendToBeVisual: true });
  const w = dom.window as any;
  const restore = replaceGlobals({ window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { TagRequestCard } = await import("../SessionTagReview");
  const root = createRoot(w.document.getElementById("root"));
  try {
    await React.act(async () => root.render(
      <TagRequestCard conversationId="c1" meId="u-dee" avatar={null} busy={false} onBringIn={() => {}} onDismiss={() => {}}
        request={{ grantee_user_id: "u-cy", grantee_name: "Cy Ray", tagged_by: "u-dee", can_bring_in: false, runner_name: "Ada" } as any} />,
    ));
    const card = w.document.querySelector("[data-tag-request]") as HTMLElement;
    assert.match(card.textContent!, /Cy Ray can't see this session yet\. Waiting on Ada to bring them in/);
    assert.equal(card.querySelectorAll("button").length, 0);
  } finally {
    await React.act(async () => root.unmount());
    restore();
  }
});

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
