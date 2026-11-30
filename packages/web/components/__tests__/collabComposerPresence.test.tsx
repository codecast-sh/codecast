import { describe, expect, test } from "bun:test";
import { composerPresenceEnabled, hasCoOwner, presenceMember, typingRows } from "../../lib/composerPresence";

const row = (user_id: string, user_name: string, draft_text?: string) => ({ user_id, user_name, user_color: "#000", draft_text });

describe("composer presence rules", () => {
  test("presence mounts on every real conversation, private or shared, and never on an optimistic stub", () => {
    expect(composerPresenceEnabled({ _id: "jx7abcdefghijklmnopqrstuvwxyz012" })).toBe(true);
    expect(composerPresenceEnabled({ _id: "3f2504e0-4f89-11d3-9a0c-0305e82c3301" })).toBe(false);
    expect(composerPresenceEnabled(null)).toBe(false);
  });

  test("a co-owner: anyone else in the owner set, or the account it runs on; never only me", () => {
    expect(hasCoOwner(["a", "b"], "a", "a")).toBe(true);
    expect(hasCoOwner(["b"], "a", "b")).toBe(true);
    expect(hasCoOwner(["a"], "a", "a")).toBe(false);
    expect(hasCoOwner([], "a", "a")).toBe(false);
    // Before I am known, nothing counts: a sole owner's session writes no rows.
    expect(hasCoOwner(["a"], "a", null)).toBe(false);
  });

  test("only rows with words count as typing; whitespace is silence", () => {
    const present = [row("a", "Ann", "hello"), row("b", "Bob", "   "), row("c", "Cy")];
    expect(typingRows(present).map((r) => r.user_id)).toEqual(["a"]);
    expect(typingRows([])).toEqual([]);
  });

  test("a typing teammate wears their roster face; a share link guest keeps the name the row carries", () => {
    const roster = [{ _id: "a", name: "Ann Lee", image: "https://x/ann.png" }];
    expect(presenceMember(row("a", "Ann", "hi"), roster)).toBe(roster[0]);
    expect(presenceMember(row("g", "Guest", "hi"), roster)).toEqual({ _id: "g", name: "Guest" });
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { CollabPresenceBar } from "../CollabComposer";

describe("composer presence line", () => {
  test("a teammate typing: the typing strip, their name, and their words", () => {
    const html = renderToStaticMarkup(<CollabPresenceBar conversationId="c1" present={[row("a", "Ann Lee", "use the existing hook")]} showHere={false} />);
    expect(html).toContain('data-sv-composer-presence="typing"');
    expect(html).toContain("Ann Lee is typing");
    expect(html).toContain("use the existing hook");
    expect(html).toContain("grid-rows-[1fr]");
  });

  test("a teammate merely present on a team session: the line stays folded, nothing announced", () => {
    const html = renderToStaticMarkup(<CollabPresenceBar conversationId="c1" present={[row("a", "Ann Lee")]} showHere={false} />);
    expect(html).toContain('data-sv-composer-presence="off"');
    expect(html).toContain("grid-rows-[0fr]");
    expect(html).not.toContain("is here");
  });

  test("a share link guest merely present: each face is a named control", () => {
    const html = renderToStaticMarkup(<CollabPresenceBar conversationId="c1" present={[row("g", "Guest"), row("h", "Hal")]} showHere />);
    expect(html).toContain('data-sv-composer-presence="here"');
    expect(html).toContain('aria-label="Guest"');
    expect(html).toContain('aria-label="Hal"');
  });

  test("more people than faces: four faces, then a +N disc for the rest", () => {
    const people = ["a", "b", "c", "d", "e", "f"].map((id) => row(id, id.toUpperCase()));
    const html = renderToStaticMarkup(<CollabPresenceBar conversationId="c1" present={people} showHere />);
    expect(html).toContain('aria-label="D"');
    expect(html).not.toContain('aria-label="E"');
    expect(html).toContain("+2");
  });
});
