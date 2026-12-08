import { describe, expect, test } from "bun:test";
import { formatModGuide } from "./guide";

describe("mod guide for agents", () => {
  test("an external kind is named by id with nothing to create; a stored kind keeps its create verb", () => {
    const text = formatModGuide([{
      name: "acme", title: "Acme", fences: [],
      objects: [
        { prefix: "contact", title: "Contact", fields: ["role"], external: true },
        { prefix: "bug", title: "Bug", fields: [] },
        { prefix: "node", title: "Prompt node", fields: [], external: true, ids: "slug" },
      ],
    }]);
    expect(text).toContain("nothing to create first): contact-<id>");
    expect(text).not.toContain("cast obj create contact");
    expect(text).toContain("cast obj create bug");
    expect(text).toContain("node-<slug> (Prompt node)");
    expect(text).not.toContain("node-<id>");
  });
});
