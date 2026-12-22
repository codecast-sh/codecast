// ANOTHER PERSON'S EMAIL REACHES A CLIENT ONLY THROUGH lib/personNaming.ts.
//
// A person can hide their email (users.hide_email). The setting holds only if no
// function returns someone else's `email` straight off their row: `emailFor` and
// `personNameFor` are the one place that reads the setting, for the person
// themselves and a team admin on the team page. This guard scans every source
// file, one top-level function at a time, for the three ways a row's address
// leaves it:
//   1. a returned field whose key names an email, taking its value from a person's
//      row (`email: user.email`, `author_email: u?.email ?? null`)
//   2. the address as a name fallback (`user.name || user.email`)
//   3. the part before the @ (`user.email.split("@")[0]`)
// Anything it finds must be on EMAIL_READS with the reason it is allowed, so a new
// query that returns another person's email fails here until it goes through the
// helper. A stale entry fails too, so the list only shrinks.
//
// What it cannot see: an email copied into a local first (`const e = u.email`),
// or a row whose variable is not named like a person (the receiver pattern below).
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = import.meta.dir;

// A variable that holds a users row (or a membership's user).
const PERSON = String.raw`(?:u|user|\w*User|owner\w*|actor|author|person|assignee|inviter|me|poster|starter|creator|sender|target|contributor|member|who)`;
const FIELD = new RegExp(String.raw`(?:\b\w*[eE]mail\w*\s*:|\.\w*[eE]mail\w*\s*=(?!=))\s*\(?\s*${PERSON}\??\.email\b`, "g");
const FALLBACK = new RegExp(String.raw`(?:\|\||\?\?)\s*\(?\s*${PERSON}\??\.email\b`, "g");
const LOCAL_PART = new RegExp(String.raw`\b${PERSON}\??\.email\??\.split\(`, "g");

/** Returned fields that read another person's email off their row, `file:function` -> why it is allowed.
 *  SERVER: the value never reaches a client. NEXT: it does, so it is a place the setting is not yet honored,
 *  and the surfaces PR of #602 moves it onto the helper. */
const SERVER = (why: string) => `server-only: ${why}`;
const NEXT = (why: string) => `leaks today, next PR: ${why}`;
const EMAIL_FIELDS = new Map<string, string>([
  ["slackSync.ts:teammateHandles", SERVER("an internal query that builds handles for Slack matching")],
  ["slackSync.ts:mapSlackPerson", NEXT("matches a teammate by handle (the part before the @) and answers with who it matched")],
  ["slackSync.ts:linkSignedInPerson", SERVER("an internal mutation that matches the signed-in person's own address to their Slack person")],
  ["slackSync.ts:pushContext", SERVER("an internal query that builds handles for a Slack push")],
  ["conversations.ts:searchForCLI", NEXT("owner_email and author_email on CLI search rows")],
  ["conversations.ts:feedForCLI", NEXT("owner_email and author_email on CLI feed rows")],
  ["conversations.ts:stampInboxViewerFields", NEXT("author_email and owner_email on every inbox row")],
  ["teamBilling.ts:seatContext", SERVER("an internal query that hands the caller's own address to the billing action")],
  ["managedDevices.ts:adminOverview", NEXT("an admin page listing each device's person, which reads through adminPageViewer")],
  ["modLocal.ts:callerOf", NEXT("tells a shared mod's author the address of whoever called it")],
  ["lib/issueMapping.ts:normalizeLinearIssue", SERVER("maps a Linear user's own address from the tracker, not a codecast person")],
  ["lib/issueMapping.ts:normalizeLinearComment", SERVER("maps a Linear user's own address from the tracker, not a codecast person")],
  ["lib/ownersChange.ts:toOwnerCandidate", NEXT("the owner picker's candidates carry each teammate's address")],
  ["lib/conversationBasics.ts:conversationAuthorForAccess", NEXT("the author of a session as the team and owner read it")],
  ["accessLog.ts:listForTeam", NEXT("the access log's actor_email and the name fallback")],
  ["sessionOwnership.ts:toOwnerInfo", NEXT("owner info on session rows")],
  ["decisionHandoff.ts:handoffPartyCore", NEXT("the hand-off roster")],
  ["verification.ts:findUser", SERVER("an internal query for the sign-in flow")],
  ["orgInit.ts:computeAnalysisActivity", NEXT("member addresses in the org analysis input")],
  ["decisionAreas.ts:areasRoster", NEXT("the areas roster")],
  ["teamActivity.ts:getTeamActivityFeed", NEXT("actor.email on the team activity feed")],
  ["lib/optOutGroups.ts:accountKeys", SERVER("the keys a telemetry group counted a person by, matched on the server when their data is deleted")],
  ["mcpConsent.ts:consentInfo", SERVER("the signed-in person's own account on the consent screen")],
  ["accountSwitch.ts:recoveryDecision", SERVER("a Claude account profile's address on the person's own device, not another person's row")],
  ["teamHosts.ts:performJoinTeamHost", SERVER("feeds the Linux username matcher on the server")],
  ["mcpTools.ts:whoami", SERVER("the signed-in person's own account")],
  ["migrations.ts:setStaff", SERVER("an internal migration")],
  ["teamDiscovery.ts:pendingRequests", NEXT("an admin's join-request list, which reads through adminPageViewer")],
  ["daemonLogs.ts:adminList", SERVER("the staff console, behind the isStaff gate")],
  ["daemonLogs.ts:adminGetUsers", SERVER("the staff console, behind the isStaff gate")],
  ["tokenSpend.ts:findPeople", SERVER("an internal query for the spend report")],
  ["tokenSpend.ts:report", SERVER("an internal action for the spend report")],
  ["assistant/freeGate.ts:freeTurnRefusal", SERVER("the signed-in person's own address in their own verify prompt")],
  ["billing.ts:checkoutContext", SERVER("an internal query that hands the caller's own address to the checkout")],
  ["billing.ts:startCheckout", SERVER("the caller's own address, sent to the payment page")],
  ["passkeys.ts:storePasskey", SERVER("the notice goes to the person's own address")],
  ["orgTemplateLearning.ts:workspaceFacts", NEXT("member addresses in the facts a role template learns from")],
  ["users.ts:myEmails", SERVER("the signed-in person's own addresses")],
  ["users.ts:getDaemonStatus", SERVER("the staff console, behind the isStaff gate")],
  ["emails/digest.ts:sweep", SERVER("the digest goes to the person's own address")],
  ["emails/send.ts:notifyPasswordChanged", SERVER("the notice goes to the person's own address")],
  ["teams.ts:addTeamMember", SERVER("the seat check compares addresses on the server")],
  ["teams.ts:getTeamMembers", NEXT("the roster behind presence, pickers, chat, calls and the team page")],
  ["teams.ts:sendInviteEmail", NEXT("the inviter's address goes out in the invite email")],
  ["teams.ts:updateUserTeamAndRole", SERVER("the seat check compares addresses on the server")],
]);

/** Name fallbacks to the address and `email.split("@")` reads, per file, as a count that can only fall. Each is
 *  either server-only (a notification or an email body) or a name returned to a teammate, which the surfaces PR
 *  moves onto personNameFor; the count drops as it does. A new one fails until it is written that way. */
const ADDRESS_NAMES = new Map<string, number>([
  ["codeComments.ts", 1],
  ["slackSync.ts", 2],
  ["orgGoals.ts", 2],
  ["collab.ts", 1],
  ["conversations.ts", 7],
  ["teamCliFloor.ts", 1],
  ["decisionDiscussion.ts", 2],
  ["sources/sentry.ts", 1],
  ["sessionAssignmentNotifications.ts", 5],
  ["changeApprovals.ts", 2],
  ["lib/folderMove.ts", 1],
  ["lib/decisionAudience.ts", 1],
  ["lib/personLabel.ts", 1],
  ["lib/liveArtifactAccess.ts", 2],
  ["lib/changeApprovalCards.ts", 2],
  ["lib/personWait.ts", 1],
  ["lib/anchorBootstrap.ts", 2],
  ["lib/deployProjects.ts", 1],
  ["lib/displayNames.ts", 1],
  ["lib/issueMapping.ts", 2],
  ["lib/ownersChange.ts", 3],
  ["lib/replayWrites.ts", 1],
  ["lib/sessionCard.ts", 2],
  ["lib/emailProof.ts", 1],
  ["lib/sessionTell.ts", 2],
  ["lib/actor.ts", 2],
  ["anchors.ts", 2],
  ["orgHealth.ts", 1],
  ["taskMining.ts", 2],
  ["comments.ts", 2],
  ["accessLog.ts", 1],
  ["orgLineMerge.ts", 2],
  ["callChat.ts", 2],
  ["ciLeases.ts", 1],
  ["devices.ts", 1],
  ["sessionOwnership.ts", 1],
  ["orgAutonomyDefault.ts", 1],
  ["decisionHandoff.ts", 2],
  ["orgInit.ts", 3],
  ["savedViews.ts", 1],
  ["decisionAreas.ts", 1],
  ["decisionThread.ts", 2],
  ["reviewNotes.ts", 1],
  ["calls.ts", 1],
  ["orgRoles.ts", 1],
  ["transcripts.ts", 1],
  ["teamHosts.ts", 1],
  ["decisionShareOut.ts", 1],
  ["orgProposals.ts", 1],
  ["projectUpdates.ts", 5],
  ["threadMembershipSweep.ts", 1],
  ["teamSuggestions.ts", 2],
  ["sessionDecisions.ts", 2],
  ["docSync.ts", 2],
  ["threadKit.ts", 1],
  ["originator.ts", 2],
  ["initiatives.ts", 1],
  ["org.ts", 3],
  ["deployTargetRequest.ts", 1],
  ["deployPause.ts", 2],
  ["orgSaid.ts", 2],
  ["teamDiscovery.ts", 2],
  ["accountPool.ts", 2],
  ["orgRootSeat.ts", 1],
  ["pendingMessages.ts", 4],
  ["notifications.ts", 1],
  ["staleCards.ts", 2],
  ["roleCheckRepair.ts", 1],
  ["sendAttribution.ts", 6],
  ["appConnections.ts", 1],
  ["follow.ts", 1],
  ["sessionAgents.ts", 1],
  ["workQueue.ts", 1],
  ["tasks.ts", 7],
  ["teams.ts", 3],
  ["agentTasks.ts", 3],
]);

function sources(): string[] {
  const out: string[] = [];
  (function walk(dir: string) {
    for (const name of readdirSync(dir)) {
      if (name === "_generated" || name === "node_modules") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !/\.test\.ts$|\.testkit\.ts$/.test(name)) out.push(path);
    }
  })(ROOT);
  return out.filter((p) => relative(ROOT, p) !== "lib/personNaming.ts");
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|\s)\/\/.*$/gm, "$1");
}

// A top-level declaration starts in column 0.
const UNIT_START = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:const|function|let)\s+(\w+)/;

/** `function name` -> its source, for every top-level unit of a file. */
function unitsOf(text: string): Map<string, string> {
  const units = new Map<string, string>();
  let name = "(top level)";
  let buf: string[] = [];
  const flush = () => { if (buf.length) units.set(name, (units.get(name) ?? "") + buf.join("\n")); };
  for (const line of stripComments(text).split("\n")) {
    const m = UNIT_START.exec(line);
    if (m) { flush(); name = m[1]; buf = []; }
    buf.push(line);
  }
  flush();
  return units;
}

/** The functions of a file that return a person's email off their row. */
function emailFieldsIn(text: string): string[] {
  const found: string[] = [];
  for (const [name, body] of unitsOf(text)) {
    FIELD.lastIndex = 0;
    if (FIELD.test(body)) found.push(name);
  }
  return found;
}

/** How many times a file names a person by their address or the part before the @. */
function addressNamesIn(text: string): number {
  const code = stripComments(text);
  return (code.match(FALLBACK) ?? []).length + (code.match(LOCAL_PART) ?? []).length;
}

const read = (path: string) => readFileSync(path, "utf8");

test("no function returns another person's email without lib/personNaming", () => {
  const found = sources().flatMap((p) => emailFieldsIn(read(p)).map((n) => `${relative(ROOT, p)}:${n}`));
  expect(found.filter((k) => !EMAIL_FIELDS.has(k))).toEqual([]);
});

test("every allowlisted email field still exists", () => {
  const found = new Set(sources().flatMap((p) => emailFieldsIn(read(p)).map((n) => `${relative(ROOT, p)}:${n}`)));
  expect([...EMAIL_FIELDS.keys()].filter((k) => !found.has(k))).toEqual([]);
});

test("no file names a person by their address more often than it is allowed to", () => {
  const counts = new Map(sources().map((p) => [relative(ROOT, p), addressNamesIn(read(p))] as const).filter(([, n]) => n > 0));
  const over = [...counts].filter(([f, n]) => n > (ADDRESS_NAMES.get(f) ?? 0)).map(([f, n]) => `${f}: ${n} > ${ADDRESS_NAMES.get(f) ?? 0}`);
  expect(over).toEqual([]);
  // The allowance falls with the code: lower it when a read goes.
  const slack = [...ADDRESS_NAMES].filter(([f, n]) => (counts.get(f) ?? 0) < n).map(([f, n]) => `${f}: ${counts.get(f) ?? 0} < ${n}`);
  expect(slack).toEqual([]);
});

test("the scan finds a leak and passes a read through the helper", () => {
  // The scan itself: a leak is found, a read through the helper is not.
  expect(emailFieldsIn("export const q = query({ handler: async () => ({ email: user.email }) });\n")).toEqual(["q"]);
  expect(emailFieldsIn("export const q = query({ handler: async () => ({ email: emailFor(user, viewer) }) });\n")).toEqual([]);
  expect(emailFieldsIn("function stamp(row) {\n  row.author_email = author?.email ?? null;\n}\n")).toEqual(["stamp"]);
  expect(addressNamesIn("const n = user.name || user.email;\nconst l = u.email.split('@')[0];\n// u.name || u.email\n")).toBe(2);
});
