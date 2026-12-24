import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TRACKER_MARKS } from "@codecast/shared/render/trackerMarks";
import { APP_LOOK } from "../../lib/appLook";
import { IssueLink, TaskIssueLink } from "./IssueLink";

describe("IssueLink", () => {
  test("every tracker draws its own logo, not a generic icon", () => {
    for (const provider of Object.keys(TRACKER_MARKS)) {
      const html = renderToStaticMarkup(<IssueLink provider={provider} label="X-1" url="https://example.com/x" />);
      expect(html, provider).toContain(`data-glyph="${provider}"`);
      expect(html, provider).not.toContain("lucide");
      // Inked in the surface's own colour, so it reads on light and dark.
      expect(html, provider).toContain('fill="currentColor"');
    }
  });

  test("the integrations page and every other user of the app look get the same logo", () => {
    for (const id of ["github", "linear", "kaneo"] as const) {
      const Icon = APP_LOOK[id].icon;
      expect(renderToStaticMarkup(<Icon />)).toContain(`data-glyph="${id}"`);
    }
  });

  test("an unknown tracker keeps the plug", () => {
    expect(renderToStaticMarkup(<IssueLink provider="mystery" label="M-1" url="https://example.com/m" />)).toContain("lucide-plug");
  });

  test("with no address it is the same mark and name, and not a link", () => {
    const html = renderToStaticMarkup(<IssueLink provider="kaneo" label="WEB-7" url="" />);
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("href");
    expect(html).toContain("WEB-7");
    expect(html).toContain('data-glyph="kaneo"');
  });

  test("the address is the title unless the surface says more, and the copy gives the address", () => {
    const html = renderToStaticMarkup(<IssueLink provider="linear" label="ENG-42" url="https://linear.app/a/issue/ENG-42" />);
    expect(html).toContain('title="https://linear.app/a/issue/ENG-42"');
    expect(html).toContain('data-copy-ref="https://linear.app/a/issue/ENG-42"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  test("icon={false} leaves the name alone", () => {
    expect(renderToStaticMarkup(<IssueLink provider="github" label="a/b#1" url="https://github.com/a/b/issues/1" icon={false} />)).not.toContain("<svg");
  });

  test("a task's link carries its sync state in the title and a dot for an error", () => {
    const external = { provider: "github" as const, id: "1", identifier: "a/b#1", url: "https://github.com/a/b/issues/1", remote_updated_at: 1, synced_at: Date.now(), last_error: "boom" };
    const html = renderToStaticMarkup(<TaskIssueLink external={external} />);
    expect(html).toContain("a/b#1");
    expect(html).toContain("Sync error: boom");
    expect(html).toContain("bg-sol-red");
  });
});
