import { describe, expect, test } from "bun:test";
import { formatAnchorText, formatTextReply, parseTextArrival } from "./textArrival";

describe("text arrivals", () => {
  test("a text into the personal agent reads back as the person's words under their name", () => {
    const sent = formatAnchorText({ name: "Ashot", handle: "+14155551234", body: "what's blocking\nthe release?" });
    expect(sent).toContain("cast text me");
    expect(parseTextArrival(sent)).toEqual({ from: "Ashot · by text", body: "what's blocking\nthe release?" });
  });

  test("with no name it falls back to the number, and a decision line stays out of the bubble", () => {
    const sent = formatAnchorText({ handle: "+14155551234", body: "the second one", decision: { short_id: "sd-9", id: "x", question: "Which region?" } });
    expect(parseTextArrival(sent)).toEqual({ from: "+14155551234 · by text", body: "the second one" });
  });

  test("a reply to an agent's text names the person, their own or a teammate", () => {
    const own = formatTextReply({ fromName: "Ashot", toSelf: true, asked: "Drop it?", body: "yes" });
    expect(own).toContain("Ashot (your person) replied by text");
    expect(parseTextArrival(own)).toEqual({ from: "Ashot · by text", body: "yes" });
    const mate = formatTextReply({ fromName: "Jo", handle: "jo", toSelf: false, asked: "Fix or revert?", body: "revert" });
    expect(mate).toContain("cast text @jo");
    expect(parseTextArrival(mate)).toEqual({ from: "Jo · by text", body: "revert" });
  });

  test("anything else is not a text", () => {
    for (const t of ["hello", "[Image #1]\n\nlook", "[A text from me]\n\nhi", "[x replied by text to what you texted: \"a\".]\nno blank line"]) {
      expect(parseTextArrival(t)).toBeNull();
    }
  });
});
