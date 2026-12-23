// `personNameFor(person, null)` names a person for nobody in particular, so for a person who hides nothing it gives what main
// wrote there. It is allowed only where main wrote the FULL address, for people inside the team (a team's own activity line,
// an admin's notification). Everywhere main wrote only the part before the @, and everywhere text leaves the team (GitHub,
// Slack, an invite, a public page), the name is `publicPersonName(u) ?? <main's word>`: a chosen name or a GitHub login.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dir;
// file -> why the full address stays there.
const FULL_ADDRESS_SITES: Record<string, string> = {
  "lib/personNaming.ts": "the definition and its docs",
  "lib/ownersChange.ts": "main named the person by name or address in the error the team member reads",
  "org.ts": "a hider only: main wrote the address in the roster row, a person who hides one reads as the neutral word",
  "sessionAssignmentNotifications.ts": "main named the actor by name or address in a notification for the team",
  "teamDiscovery.ts": "main named the person by name or address in a notification for the team's admins",
  "teams.ts": "main named the member by name or address on the team's activity rows and notifications",
};

const CALL = /personNameFor\([^()]*(\([^()]*\)[^()]*)*,\s*null\)/;

function sources(dir: string, base = ""): string[] {
  return readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) return e.name === "_generated" || e.name === "node_modules" ? [] : sources(dir, rel);
    return /\.ts$/.test(e.name) && !/\.(test|testkit)\.ts$/.test(e.name) ? [rel] : [];
  });
}

describe("personNameFor with no viewer", () => {
  const using = sources(ROOT).filter((f) => CALL.test(readFileSync(join(ROOT, f), "utf8")));
  test("is used only where main wrote the full address", () => {
    expect(using.filter((f) => !(f in FULL_ADDRESS_SITES))).toEqual([]);
  });
  test("every listed file still uses it", () => {
    expect(Object.keys(FULL_ADDRESS_SITES).filter((f) => !using.includes(f))).toEqual([]);
  });
});
