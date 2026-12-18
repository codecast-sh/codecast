// The terminal line under a permission ask: it names the machine the command
// runs on when that is not the asking session's own (a `cast decide --run --on`
// card), so a Yes never runs something on the person's laptop unseen.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunFallbackLine } from "./RunFallbackLine";

const argv = ["browser", "extension", "link", "--host", "i-1"];

test("a run sent to another machine names it beside the command", () => {
  const html = renderToStaticMarkup(<RunFallbackLine run={{ argv, state: "waiting", machine: "Ashot Main Mac" }} />);
  expect(html).toContain("cast browser extension link --host i-1");
  expect(html).toContain("data-run-machine");
  expect(html).toContain("on Ashot Main Mac");
});

test("a run on the session's own machine shows only the command, in its folder", () => {
  const html = renderToStaticMarkup(<RunFallbackLine run={{ argv, state: "waiting", cwd: "/repo" }} />);
  expect(html).toContain("cd /repo &amp;&amp; cast browser extension link");
  expect(html).not.toContain("data-run-machine");
});

test("nothing is drawn once the run has left the card", () => {
  expect(renderToStaticMarkup(<RunFallbackLine run={{ argv, state: "queued", machine: "Ashot Main Mac" }} />)).toBe("");
});
