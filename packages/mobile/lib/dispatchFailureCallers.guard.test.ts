import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

// The root line (components/DispatchFailureNotice) says a refused write in the
// web's words. A screen that catches the same refusal and says it again tells
// the person twice. So every place in the app that catches a failure and shows
// something asks first: wasDispatchFailureReported (web lib/dispatchBinding)
// keeps the screen quiet, callerTells (lib/dispatchFailureNotice) keeps the
// line quiet. This walks the app for such places. A place whose failure never
// comes from a store action is counted in NOT_A_STORE_WRITE, with what it is.
// A new one fails here until it asks or is counted.

const ROOT = join(import.meta.dir, "..");
const ASKS = /\b(wasDispatchFailureReported|callerTells)\(/;
/** What puts words in front of the person: a notice, an alert, or a state a screen draws as its error. */
const SPEAKS = /\b(show(Notice|Toast|Failure)|appAlert|alert|set\w*(Error|Problem|Feedback|Failed|Refused))\(/;

const NOT_A_STORE_WRITE: Record<string, [number, string]> = {
  "app/accounts.tsx": [1, "the sign-in is a Convex mutation of its own (components/accounts/claudeSignIn)"],
  "app/auth/login.tsx": [4, "signing in"],
  "app/auth/signup.tsx": [4, "signing up"],
  "app/org/[id]/index.tsx": [1, "provisioning a role is a Convex mutation of its own"],
  "app/passkeys.tsx": [2, "the passkey endpoints"],
  "app/session/[id].tsx": [5, "sending threw before it reached the store, the public link's own mutation, a fork that could not start, and two scroll jumps"],
  "components/RepoIconSheet.tsx": [1, "the photo library and the upload"],
  "components/VaultFence.tsx": [1, "revealing a value is a Convex action"],
  "components/accounts/SignInSteps.tsx": [2, "reading the pasted code, and the sign-in's own mutation"],
  "components/auth/CertificateField.tsx": [1, "opening the picked certificate on the phone"],
  "components/auth/ConnectAccount.tsx": [1, "connecting an existing account is Convex mutations of its own"],
  "components/calls/CallNotesBlock.tsx": [1, "the clipboard"],
  "components/calls/CallThread.tsx": [1, "the call thread's own mutation"],
  "components/calls/GuestDoor.tsx": [2, "the guest link's own mutations"],
  "components/chat/chatUpload.ts": [2, "the camera and the file picker"],
  "components/decisions/DecisionCard.tsx": [1, "the passkey check before an approval"],
  "components/pr/PullActs.tsx": [1, "merging and reviewing are Convex actions that write to GitHub"],
  "components/projects/ProjectIconSheet.tsx": [1, "the photo library and the upload"],
  "components/session/NewSessionSheet.tsx": [1, "the create threw before it reached the store (watchSessionCreate has the rest)"],
  "components/settings/PhonePage.tsx": [1, "copying the number or pairing text to the clipboard"],
  "components/settings/SettingsPages.tsx": [2, "deleting the account and the team's invite code are Convex calls of their own"],
  "lib/screenRecordingSend.ts": [3, "the photo library, and the recording's own mutations and upload"],
  "lib/serverSwitch.ts": [3, "reading the phone's own server list, and saving to it when switching and when removing"],
};

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) return name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(name) && !/\.(test|testkit|d)\.tsx?$/.test(name) ? [path] : [];
  });
}

/** The text of every handler of a failure in `text`: a .catch, a .then's second function, a try's catch. */
function handlers(file: string, text: string): string[] {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const named = new Map<string, string>();
  const found: ts.Node[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) named.set(node.name.text, node.initializer.getText(tree));
    if (ts.isFunctionDeclaration(node) && node.name) named.set(node.name.text, node.getText(tree));
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const handler = node.expression.name.text === "catch" ? node.arguments[0] : node.expression.name.text === "then" ? node.arguments[1] : undefined;
      if (handler) found.push(handler);
    }
    if (ts.isCatchClause(node)) found.push(node.block);
    ts.forEachChild(node, walk);
  };
  walk(tree);
  return found.map((h) => (ts.isIdentifier(h) ? named.get(h.text) ?? "" : h.getText(tree)));
}

const unasked = (file: string, text: string) => handlers(file, text).filter((h) => SPEAKS.test(h) && !ASKS.test(h));

describe("a screen that reports a failure never repeats the root line", () => {
  test("every place that catches a failure and shows it asks, or is no store write", () => {
    const left: Record<string, number> = {};
    for (const file of ["app", "components", "hooks", "lib"].flatMap(sources)) {
      const count = unasked(file, readFileSync(join(ROOT, file), "utf8")).length;
      if (count > 0) left[file] = count;
    }
    expect(left).toEqual(Object.fromEntries(Object.entries(NOT_A_STORE_WRITE).map(([file, [count]]) => [file, count])));
  });

  test("finds each way to catch one, and a handler that asks passes", () => {
    const left = (text: string) => unasked("x.tsx", text).length;
    expect(left(`store.save().catch((e) => showNotice("no"))`)).toBe(1);
    expect(left(`store.save().then(() => {}, (e) => showNotice("no"))`)).toBe(1);
    expect(left(`async function f() { try { await store.save(); } catch (e) { appAlert("no"); } }`)).toBe(1);
    expect(left(`const failed = (e) => { setError("no"); }; store.save().catch(failed)`)).toBe(1);
    expect(left(`store.save().catch((e) => { if (!wasDispatchFailureReported(e)) showNotice("no"); })`)).toBe(0);
    expect(left(`store.save().catch((e) => { callerTells(e); appAlert("no"); })`)).toBe(0);
    expect(left(`store.save().catch(() => {})`)).toBe(0);
  });

  // Not a handler of its own, so the walk cannot see it: the shared task create hands its refusal to this one.
  test("the task create's reporter asks too", () => {
    expect(readFileSync(join(ROOT, "app/_layout.tsx"), "utf8")).toMatch(/setTaskErrorReporter\(\(msg, error\) => \{ if \(!wasDispatchFailureReported\(error\)\)/);
  });
});

describe("the root line", () => {
  // The writes a last run left behind are sent once the bridge has bound the store, before the server confirms the
  // sign-in: the line runs exactly as long as the bridge, and is there first.
  test("mounts with the store's feeders, before them", () => {
    const layout = readFileSync(join(ROOT, "app/_layout.tsx"), "utf8");
    expect(layout).toMatch(/\{isAuthenticated \|\| isLoading \? <DispatchFailureNotice \/> : null\}\s*\{isAuthenticated \|\| isLoading \? <StoreSyncBridge \/> : null\}/);
    expect(layout.match(/<DispatchFailureNotice \/>/g)).toHaveLength(1);
  });
});
