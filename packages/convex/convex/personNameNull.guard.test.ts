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
  "sessionAssignmentNotifications.ts": "main named the actor by name or address in a notification for the team",
  "teamDiscovery.ts": "main named the person by name or address in a notification for the team's admins",
  "callChat.ts": "main named the poster by name or address in the relay the call's own team reads",
  "ciLeases.ts": "main named the user by name or address in the lease note for the team",
  "codeComments.ts": "main named the actor by name or address in the team's comment notification",
  "collab.ts": "main named the actor by name or address in the team's notification",
  "comments.ts": "main named the actor and the author by name or address in the team's notification and thread",
  "deployPause.ts": "main named the person by name or address in the team's deploy notice",
  "deployTargetRequest.ts": "main named the asker by name or address in the request the team reads",
  "docSync.ts": "main named the actor and the presence by name or address, which a link guest reads through publicPersonLabel",
  "expectations.ts": "main named the editor by name or address in the proposal the team reads",
  "initiatives.ts": "main named the person by name or address in the team's initiative line",
  "lib/callSpeakers.ts": "a person who hides theirs only: stored under their own name, new in this change",
  "lib/deployProjects.ts": "main named the asker by name or address on the deploy request the team reads",
  "lib/folderMove.ts": "main named the owner by name or address in the team's move notice",
  "lib/readAccess.ts": "the same words collab.ts uses for a teammate's request, in a notification for the team",
  "lib/personWait.ts": "main named the person by name or address in the wait card the team reads",
  "notifications.ts": "main named the person by name or address in the team's notification",
  "orgAutonomyDefault.ts": "main named the person by name or address in the team's activity line",
  "orgRoles.ts": "main named the person by name or address in the team's role activity",
  "orgRootSeat.ts": "main named the person by name or address in the team's activity line",
  "orgSaid.ts": "main named the speaker by name or address in the team's org log",
  "projectUpdates.ts": "main named the person by name or address in the project's update the team reads",
  "reviewNotes.ts": "main named the person by name or address in the note the team reads",
  "roleCheckRepair.ts": "main named the person by name or address in the role note the team reads",
  "roleFailover.ts": "main named the person by name or address in the role note the team reads",
  "threadMembershipSweep.ts": "main named the author by name or address in the thread the team reads",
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

// Text that leaves the team names a person by a chosen name or a GitHub login only.
const LEAVES_THE_TEAM: Array<[string, string]> = [
  ["slackSync.ts", "let name = publicPersonName(author)"],
  ["teams.ts", "inviter_name: publicPersonName(inviter)"],
  ["changeApprovals.ts", "return publicPersonName(u)"],
  ["lib/changeApprovalCards.ts", "(publicPersonName(u) ??"],
];
describe("text that leaves the team", () => {
  for (const [file, line] of LEAVES_THE_TEAM) {
    test(`${file} names a person with publicPersonName`, () => {
      expect(readFileSync(join(ROOT, file), "utf8")).toContain(line);
    });
  }
});
