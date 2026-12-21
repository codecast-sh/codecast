import { describe, expect, test } from "bun:test";
import { brandArtifactHtml } from "./artifactPages";
import { PAGE_HOSTED_JS } from "@codecast/shared/contracts";

describe("brandArtifactHtml", () => {
  const opts = { title: "Q3 <Report>", author: "Ashot", updatedAt: 1700000000000, shareUrl: "https://codecast.sh/a/x1" };

  test("injects the bar after <body> and og meta after <head>", () => {
    const out = brandArtifactHtml("<html><head><title>T</title></head><body class=\"x\"><h1>hi</h1></body></html>", opts);
    expect(out.indexOf("og:title")).toBeGreaterThan(out.indexOf("<head>"));
    expect(out.indexOf("og:title")).toBeLessThan(out.indexOf("<title>"));
    expect(out.indexOf("__cc_bar")).toBeGreaterThan(out.indexOf("<body"));
    expect(out.indexOf('id="__cc_bar"')).toBeLessThan(out.indexOf("<h1>"));
    expect(out).toContain("<title>T</title>");
  });

  test("escapes the title everywhere it appears", () => {
    const out = brandArtifactHtml("<body></body>", opts);
    expect(out).toContain("Q3 &lt;Report&gt;");
    expect(out).not.toContain("Q3 <Report>");
  });

  test("prepends the bar when there is no body tag", () => {
    const out = brandArtifactHtml("<div>fragment</div>", opts);
    expect(out.startsWith("\n<style id=\"__cc_style\">")).toBe(true);
    expect(out).toContain("<div>fragment</div>");
    expect(out).not.toContain("og:title");
  });

  test("always renders the minimize control and the restore pill", () => {
    const out = brandArtifactHtml("<body></body>", opts);
    expect(out).toContain('id="__cc_hide"');
    expect(out).toContain('id="__cc_pill"');
  });

  test("a framed page starts minimized unless the viewer restored the bar", () => {
    // Embeds (conversation, decision queue) frame the page and supply their
    // own chrome; the bar collapses into the corner pill by default there.
    const out = brandArtifactHtml("<body></body>", opts);
    // Framed by an iframe embed, or hosted by the phone app's WebView.
    expect(out).toContain(`framed=${PAGE_HOSTED_JS}`);
    expect(out).toContain('(framed&&minPref!=="0"))setMin(true,false)');
    // The framed default is not persisted; only a click is remembered.
    expect(out).toContain("setMin(false,true)");
  });

  test("session chip renders only when a session is exposed", () => {
    const shown = brandArtifactHtml("<body></body>", { ...opts, sessionShortId: "jx1abcd", sessionTitle: "My session" });
    expect(shown).toContain('class="__cc_sess"');
    expect(shown).toContain("My session");
    const hidden = brandArtifactHtml("<body></body>", { ...opts, sessionShortId: null });
    expect(hidden).not.toContain('class="__cc_sess"');
  });

  test("session chip links the full conversation id, never the colliding short id", () => {
    const full = "jx7etg8nap9wz7zt0npak20tax8f3k33";
    const out = brandArtifactHtml("<body></body>", { ...opts, sessionShortId: "jx7etg8", sessionConversationId: full, sessionTitle: "T" });
    expect(out).toContain(`href="https://codecast.sh/conversation/${full}"`);
    // A row published before the id was stored still links something.
    const legacy = brandArtifactHtml("<body></body>", { ...opts, sessionShortId: "jx7etg8", sessionTitle: "T" });
    expect(legacy).toContain('href="https://codecast.sh/conversation/jx7etg8"');
  });

  test("carries the share url into the bar config (no copy button on the bar)", () => {
    const out = brandArtifactHtml("<body></body>", opts);
    expect(out).toContain('"shareUrl":"https://codecast.sh/a/x1"');
    expect(out).not.toContain('id="__cc_copy"');
  });

  test("without metaUrl there is no version chip and no polling config", () => {
    const out = brandArtifactHtml("<body></body>", opts);
    expect(out).not.toContain('id="__cc_ver"');
    expect(out).toContain('"metaUrl":""');
  });

  test("with metaUrl renders the version chip and embeds versions for the script", () => {
    const out = brandArtifactHtml("<body></body>", {
      ...opts,
      version: 5,
      currentVersion: 5,
      metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1",
    });
    expect(out).toContain('id="__cc_ver"');
    expect(out).toContain(">v5 <svg");
    expect(out).toContain('"metaUrl":"https://convex.codecast.sh/cli/a/x1?meta=1"');
    expect(out).toContain('"version":5');
    expect(out).toContain('"currentVersion":5');
    expect(out).not.toContain('id="__cc_latest"');
  });

  test("an old version shows the old marker and the latest link", () => {
    const out = brandArtifactHtml("<body></body>", {
      ...opts,
      version: 2,
      currentVersion: 5,
      metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1",
    });
    expect(out).toContain(">v2 (old) <svg");
    expect(out).toContain('id="__cc_latest"');
  });

  test("comment chip shows the open count and embeds it in the config", () => {
    const out = brandArtifactHtml("<body></body>", {
      ...opts,
      metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1",
      commentCount: 3,
    });
    expect(out).toContain('id="__cc_ccount"');
    expect(out).toContain(">3</span>");
    expect(out).toContain('"comments":3');
  });

  test("zero comments renders an empty chip and a zero config count", () => {
    const out = brandArtifactHtml("<body></body>", {
      ...opts,
      metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1",
      commentCount: 0,
    });
    expect(out).toContain('id="__cc_ccount"></span>');
    expect(out).toContain('"comments":0');
  });

  test("interactive bar ships the comments, manage, and history panels", () => {
    const out = brandArtifactHtml("<body></body>", {
      ...opts,
      metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1",
    });
    expect(out).toContain('id="__cc_cpanel"');
    expect(out).toContain('id="__cc_mgr"');
    expect(out).toContain('id="__cc_hist"');
    expect(out).toContain("/cli/artifacts/comment");
    expect(out).toContain("/cli/artifacts/manage");
  });

  test("the agent chip ships only on a page with a publishing session, and the script parses", () => {
    const meta = { ...opts, metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1" };
    const withAgent = brandArtifactHtml("<body></body>", { ...meta, hasAgent: true });
    expect(withAgent).toContain('id="__cc_agent"');
    expect(withAgent).toContain('"hasAgent":true');
    expect(brandArtifactHtml("<body></body>", meta)).not.toContain('id="__cc_agent"');
    const script = withAgent.match(/<script>\(function\(\)\{([\s\S]*?)\}\)\(\);<\/script>/);
    expect(() => new Function(script![1])).not.toThrow();
  });

  test("mobile styles: safe-area padding and bottom-sheet panels", () => {
    const out = brandArtifactHtml("<body></body>", opts);
    expect(out).toContain("env(safe-area-inset-bottom)");
    expect(out).toContain("env(safe-area-inset-left)");
    expect(out).toContain("border-radius: 16px 16px 0 0");
  });

  test("bar inline script parses as valid JavaScript", () => {
    const out = brandArtifactHtml("<body></body>", {
      ...opts,
      version: 2,
      currentVersion: 3,
      metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1",
      commentCount: 2,
    });
    const scripts = [...out.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) expect(() => new Function(src)).not.toThrow();
  });

  // The mutation re-checks the gates, so the page has to hand them back. If
  // this wiring is dropped, every comment and view on a gated page is refused.
  test("the bar echoes the gate tokens it was served with on every write", () => {
    const out = brandArtifactHtml("<body></body>", {
      ...opts,
      metaUrl: "https://convex.codecast.sh/cli/a/x1?meta=1&k=tok",
      commentsEnabled: true,
    });
    expect(out).toContain('var gateK=qs.get("k")||"";');
    expect(out).toContain('var gateE=qs.get("e")||"";');
    // The view beacon and both comment paths (new batch, threaded reply).
    expect([...out.matchAll(/k:gateK\|\|undefined,e:gateE\|\|undefined/g)]).toHaveLength(3);
  });
});
