// Every file that can carry a project's setup files to another tree is named
// here with how it keeps to the project's leave-out list (leftOut.ts). A new
// one fails this test until it goes through the list and says how.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.resolve(import.meta.dir, "..");

/** What reading the setup list, copying a setup file or sending a checkout's files looks like. */
const CARRIES = /setup\.copy|setupEntries\(|manifestCopyEntries|namedCopyEntries|collectCopyFiles|\bcopyFiles\(|\bcopySetupEntry\(|\.wt-setup-files|\bsetupFiles\(|createWipSnapshot(?:Strict)?\(|snapshotTreeShell\(|remoteSnapshotScript\(|createTurnSnapshot\(|\bpackCommand\(|"rsync"|"scp"|\btar -C\b|buildMirrorBundle\(|collectProjectContext(?:Async)?\(|op: "snapshot"/;

/** `uses`: the file must still name this. Files without it carry nothing to another tree, for the reason given. */
const WAYS: Record<string, { uses?: string; why: string }> = {
  "workspace/copy.ts": { uses: "leftOutNames", why: "new, warm, healed and shared worktrees: trims each file" },
  "worktreeLegacy.ts": { uses: "leftOutNames", why: "the fallback worktree: trims each file" },
  "cloud/transfer.ts": { uses: "leftOutNames", why: "a cloud start: trims each staged file; its seed takes the sync scope" },
  "remote/session-move.ts": { uses: "leftOutNames", why: "a move: trims each setup file; its snapshots and folder copies leave them out, both ways" },
  "cloud/mirror/push.ts": { uses: "const e = trim(whole)", why: "the home mirror: every entry is trimmed where it joins the bundle" },
  "cloud/syncScope.ts": { uses: "leftOutNames", why: "what a sync leaves on each machine: every setup file, under a list" },
  "cloud/syncSide.ts": { uses: "scope.setup", why: "the sync program, by the scope it is given" },
  "run/client.ts": { uses: "setupExcludes", why: "cast run's snapshot leaves them out" },
  "cloud/liveSync.ts": { uses: "copyNew", why: "a live sync, by the sync scope; a laptop copy is filled trimmed" },
  "workflow/landCopies.ts": { uses: "copyNew", why: "a landing place: trims each file" },
  "run/cli.ts": { uses: "runExcludes", why: "cast run's dry run, as the run itself" },
  "cloud/liveSyncJobs.ts": { uses: "this.scope(job)", why: "a live sync, by the sync scope; its backup stays in the same repository" },
  "cloud/syncRequests.ts": { uses: "scope?.setup", why: "cast sync, by the sync scope; a pull by name refuses them" },
  "workspace/lifecycle.ts": { uses: "copyFiles(", why: "calls copyFiles" },
  "deployAtCommit.ts": { uses: "copyFiles(", why: "calls copyFiles" },
  "workspace/cli.ts": { uses: "leaveOutLine", why: "prints how many entries a worktree goes without" },
  "workspace/copyFiles.ts": { why: "lists the files, copies none" },
  "workspace/detect.ts": { why: "guesses the list" },
  "workspace/manifest.ts": { why: "reads the list" },
  "workspace/agentFiles.ts": { why: "lists the agent files of a worktree, copies none" },
  "workspace/repairCopyList.ts": { why: "reads the list for a repair, which copies through copy.ts" },
  "workspace/resolver.ts": { why: "merges the list" },
  "workspace/starter.ts": { why: "takes the starter paths out of the list; what it writes is a tracked file" },
  "cloud/cli.ts": { why: "cast cloud seed prints what a start would carry" },
  "cloud/env/inventory.ts": { why: "counts what a start would carry" },
  "cloud/mirror/discovery.ts": { why: "reads the files the mirror and a cloud start then trim" },
  "cloud/mirror/bundle.ts": { why: "packs what it is given" },
  "wipSnapshot.ts": { why: "takes `exclude` from its caller, and pushes what treeSnapshot.ts made" },
  "treeSnapshot.ts": { uses: "setupFilesStay", why: "a checkout's own history, which may be pushed: every setup file stays out, under a list" },
  "land/commitGroups.ts": { why: "commits what the person chose, in the same checkout" },
  "daemon.ts": { why: "takes the checkout's own history (treeSnapshot.ts)" },
  "worktreeGc.ts": { why: "compares worktrees on one machine" },
  "land/shellWrites.ts": { why: "reads command names" },
  "migrate/footprint.ts": { why: "reads command names" },
  "cloud/hostTools.ts": { why: "installs tools" },
  "sim/provision.ts": { why: "installs simulators" },
  "browser/remote.ts": { why: "carries a browser profile" },
};

test("every way a setup file reaches another tree keeps to the leave-out list", () => {
  const found = fs.readdirSync(SRC, { recursive: true, encoding: "utf-8" })
    .filter((f) => f.endsWith(".ts") && !/(?:\.test|\.testkit|\.d)\.ts$|(?:^|\/)test-helpers\//.test(f) && f !== "workspace/leftOut.ts")
    .map((f) => ({ f, code: fs.readFileSync(path.join(SRC, f), "utf8").split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).join("\n") }));
  expect(found.filter(({ f, code }) => CARRIES.test(code) && !WAYS[f]).map(({ f }) => f)).toEqual([]);
  for (const [file, way] of Object.entries(WAYS)) {
    const at = found.find(({ f }) => f === file);
    expect(at && CARRIES.test(at.code) ? "carries" : `${file} no longer carries setup files: take it off the list`).toBe("carries");
    if (way.uses) expect(at!.code.includes(way.uses) ? "kept" : `${file} no longer goes through ${way.uses}`).toBe("kept");
  }
});

test("everything the home mirror sends passes the list on its way into the bundle", () => {
  const code = fs.readFileSync(path.join(SRC, "cloud/mirror/push.ts"), "utf8");
  // The first is behind `trim`; the second is the person's own hook approvals, which belong to no project.
  expect(code.match(/\bentries\.(?:push|unshift|splice|concat)\([^)]{0,20}|\[\.\.\.entries\b.{0,30}/g)).toEqual(["entries.push(entry", "entries.push({ path: CODEX_HOOK_A"]);
  expect(code.indexOf("const e = trim(whole);")).toBeLessThan(code.indexOf("entries.push(entry)"));
});
