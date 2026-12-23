// The name written where a person's words leave the team or are stored for nobody in particular: a name they chose or
// a GitHub login, and never an address or any part of one, whoever the person is and whether or not they hide theirs.
import { describe, expect, test } from "bun:test";
import { publicPersonName } from "./sendAttribution";
import { publicPersonName as labelCopy } from "./lib/personLabel";

const EMAIL = "mia.cole@acme.dev";
const kinds: Array<[string, Record<string, unknown>, string | null]> = [
  ["a name", { name: "Mia Cole", email: EMAIL }, "Mia Cole"],
  ["only a GitHub login", { github_username: "miacole", email: EMAIL }, "miacole"],
  ["only an address", { email: EMAIL }, null],
  ["an address as their name", { name: EMAIL, email: EMAIL }, null],
  ["an address as their name and a login", { name: EMAIL, github_username: "miacole", email: EMAIL }, "miacole"],
  ["a name with an @ that is no address", { name: "Mia @ Acme", email: EMAIL }, "Mia @ Acme"],
];

describe("publicPersonName", () => {
  for (const hidden of [false, true]) {
    for (const [label, person, expected] of kinds) {
      test(`${label}, ${hidden ? "hidden" : "not hidden"}`, () => {
        const u = { ...person, hide_email: hidden };
        expect(publicPersonName(u)).toBe(expected);
        expect(labelCopy(u)).toBe(expected);
      });
    }
  }
  test("the two copies agree", () => {
    for (const [, person] of kinds) expect(labelCopy(person)).toBe(publicPersonName(person));
  });
});
