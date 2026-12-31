// The render gallery holds an issue address in every form the reader knows,
// alone on a line and inside a sentence, plus one unknown host. Fails when a
// tracker or a form is added to shared/contracts/issueLinks without a row.
import { describe, expect, test } from "bun:test";
import { namesAnotherIssue, parseIssueLink } from "@codecast/shared/contracts/issueLinks";
import { TRACKER_MARKS } from "@codecast/shared/render/trackerMarks";
import { renderGalleryMessages } from "../renderGallery";
import { GALLERY_ISSUE_ADDRESSES, GALLERY_MISNAMED_LINK, GALLERY_NAMED_CODE_LINK, GALLERY_NAMED_LONG_LINK, GALLERY_OWN_ID_LINK, GALLERY_UNKNOWN_ISSUE_ADDRESS } from "../renderGalleryIssues";

const text = renderGalleryMessages(1_790_000_000_000).map((m: any) => String(m.content ?? "")).join("\n\n\u0000\n\n");
const paragraphs = text.split(/\n{2,}/);

describe("the render gallery's issue links", () => {
  test("every tracker whose address can be read has a row, Kaneo (no address to read) aside", () => {
    const seen = new Set(GALLERY_ISSUE_ADDRESSES.map((u) => parseIssueLink(u)?.provider));
    const readable = Object.keys(TRACKER_MARKS).filter((id) => id !== "kaneo");
    expect([...seen].sort()).toEqual(readable.sort());
  });

  test("each form is an issue the reader knows, alone on a line and in a sentence", () => {
    for (const url of GALLERY_ISSUE_ADDRESSES) {
      expect(parseIssueLink(url), url).not.toBeNull();
      expect(paragraphs, `${url} alone`).toContain(url);
      expect(paragraphs.some((p) => p !== url && p.includes(url)), `${url} in a sentence`).toBe(true);
    }
  });

  test("a comment anchor, a slug, and the board's side panel are among the forms", () => {
    expect(GALLERY_ISSUE_ADDRESSES.some((u) => u.includes("#issuecomment-"))).toBe(true);
    expect(GALLERY_ISSUE_ADDRESSES.some((u) => /issue\/[A-Z]+-\d+\/\w/.test(u))).toBe(true);
    expect(GALLERY_ISSUE_ADDRESSES.some((u) => u.includes("selectedIssue="))).toBe(true);
    expect(parseIssueLink(GALLERY_ISSUE_ADDRESSES.find((u) => u.includes("#issuecomment-"))!)?.url).toContain("#issuecomment-");
  });

  test("a named link with code inside, and a long one, are there to be drawn and wrapped", () => {
    expect(text).toContain(GALLERY_NAMED_CODE_LINK);
    expect(GALLERY_NAMED_CODE_LINK).toMatch(/^\[[^\]]*`[^`]+`[^\]]*\]\(/);
    expect(text).toContain(GALLERY_NAMED_LONG_LINK);
    // Long enough to wrap in a 360 px column at any text size we draw.
    expect(GALLERY_NAMED_LONG_LINK.match(/^\[([^\]]*)\]/)![1].length).toBeGreaterThan(100);
    for (const link of [GALLERY_NAMED_CODE_LINK, GALLERY_NAMED_LONG_LINK]) {
      expect(parseIssueLink(link.match(/\]\(([^)]*)\)$/)![1]), link).not.toBeNull();
    }
  });

  test("a named link and an unknown host are there too, and the unknown one is no issue", () => {
    expect(text).toMatch(/\[the bug report\]\(https:\/\/github\.com\//);
    expect(parseIssueLink(GALLERY_UNKNOWN_ISSUE_ADDRESS)).toBeNull();
    expect(paragraphs).toContain(GALLERY_UNKNOWN_ISSUE_ADDRESS);
    expect(paragraphs.some((p) => p !== GALLERY_UNKNOWN_ISSUE_ADDRESS && p.includes(GALLERY_UNKNOWN_ISSUE_ADDRESS))).toBe(true);
  });

  test("a key that looks like our own id, and words that name another issue, are there too", () => {
    const split = (link: string) => link.match(/^\[([^\]]*)\]\(([^)]*)\)$/)!.slice(1) as [string, string];
    expect(paragraphs).toContain(GALLERY_OWN_ID_LINK);
    const [words, url] = split(GALLERY_MISNAMED_LINK);
    expect(namesAnotherIssue(words, parseIssueLink(url)!)).toBe(true);
    expect(text).toContain(GALLERY_MISNAMED_LINK);
  });
});
