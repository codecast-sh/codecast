// A member with no name is called what the server says (`display_name`: their address while shown, a neutral word
// when hidden), and a hidden address never comes back from a nameless member's label.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { memberDisplayName } from "./liveEntities";

describe("memberDisplayName", () => {
  test("a name wins, then a GitHub login, then the server's label, then an address", () => {
    expect(memberDisplayName({ _id: "1", name: "Ada", display_name: "Teammate" })).toBe("Ada");
    expect(memberDisplayName({ _id: "1", github_username: "adagh", display_name: "Teammate" })).toBe("adagh");
    expect(memberDisplayName({ _id: "1", display_name: "mia@example.dev", email: "mia@example.dev" })).toBe("mia@example.dev");
    expect(memberDisplayName({ _id: "1", email: "mia@example.dev" })).toBe("mia@example.dev");
  });

  test("a member who hides the address, with no name, reads as the neutral word and not as nothing", () => {
    const hidden = { _id: "1", display_name: "Teammate" };
    expect(memberDisplayName(hidden)).toBe("Teammate");
    expect(memberDisplayName(hidden, "Unknown")).not.toBe("Unknown");
  });
});

// The three faces that once read `name || email` and so printed "?" for a nameless member who hides their address.
describe("a face of a member with no name", () => {
  for (const file of ["app/settings/notifications/page.tsx", "components/people/PeopleStrip.tsx", "components/presence/MemberFace.tsx"]) {
    test(`${file} names them through the shared helper`, () => {
      const src = readFileSync(join(import.meta.dir, "..", file), "utf8");
      expect(src).not.toMatch(/\.name\s*\|\|\s*(\w+\??\.)*email/);
      expect(src).toMatch(/emberDisplayName/);
    });
  }
});
