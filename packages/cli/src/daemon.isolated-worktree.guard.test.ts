// An isolated session whose worktree could not be made used to start in the
// repo root, so a line hand on a full disk would have edited and committed in
// the main checkout (2026-10-24). The start now fails with why, and a full
// disk latches the machine's line hold (diskFull.ts). Its waiting message then
// started it blank in that checkout anyway, through delivery, and a resume
// could place it there once its worktree was gone (Union ct-104207, Dec 1):
// both now hold for a conversation an isolated start recorded
// (isolatedStart.ts, whose rules isolatedStart.test.ts runs on real git). This
// reads the source: these paths need a booted daemon.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { functionBlock } from "./test-helpers/sourceRegion.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const daemon = fs.readFileSync(path.join(here, "daemon.ts"), "utf8");
const legacy = fs.readFileSync(path.join(here, "worktreeLegacy.ts"), "utf8");
const isolated = fs.readFileSync(path.join(here, "isolatedStart.ts"), "utf8");

describe("an isolated start never falls back to the main checkout", () => {
  test("a worktree that cannot be made, or a checkout that cannot be read, fails the start, latching a full disk", () => {
    const at = daemon.indexOf("const made = await isolatedWorktree(cwd, worktreeName || `session-${shortId}`, conversationId, makeWorktree);");
    expect(at).toBeGreaterThan(0);
    expect(daemon.slice(0, at)).toMatch(/const makeWorktree = await \([^\n]*\.freshStarts\(parsed\.start_from, cwd, isolated, createWorktree, /);
    const failure = daemon.slice(at, daemon.indexOf("worktreeResult = made;", at));
    expect(failure).toContain(`if (made && "error" in made)`);
    expect(failure).toContain("setSessionError(conversationId, error)");
    expect(failure).toMatch(/\n\s*break;\n/);
    expect(functionBlock(isolated, "isolatedWorktree").text).toContain("diskFullFailReason(root, said)");
    expect(daemon).not.toContain("falling back to repo root");
  });

  test("a delivery holds an isolated conversation's message rather than start it blank in its checkout", () => {
    const fresh = functionBlock(daemon, "startFreshSessionForDelivery").text;
    const hold = fresh.indexOf("const isolatedOnly = blankStartRefusal(conversationId);");
    expect(hold).toBeGreaterThan(0);
    expect(fresh.slice(hold)).toContain(`throw new BlankStartHoldError("claude", isolatedOnly)`);
    expect(hold).toBeLessThan(fresh.indexOf("placeFreshDeliverySession("));
  });

  test("a resume places an isolated conversation only inside its own worktree", () => {
    // The server rules' check of the resolved folder (servers/boot.ts placeRefusal) follows the worktree check.
    expect(functionBlock(daemon, "resolveResumeCwdOrRefuse").text).toMatch(/const local = await isolatedResumeCwd\([^\n]*\n\s*return local && !\(await [^\n]* \? local : null;/);
  });

  test("a worktree that could not be made again is the reason shown, before any advice to clone the repo", () => {
    const refuse = functionBlock(daemon, "refuseResumeNoLocalCheckout").text;
    expect(refuse).toContain("const unmade = remakeFailure(conversationId);");
    expect(refuse).toContain("if (!unmade && !noLocalCheckoutBannerActionable(");
    expect(refuse).toContain("const err = unmade ?? noLocalCheckoutError(");
  });

  test("createWorktree reports why it failed instead of null", () => {
    expect(functionBlock(daemon, "createWorktree").text).toContain("Promise<WorktreeResult | { error: string }>");
    expect(functionBlock(legacy, "createWorktreeLegacy").text).not.toMatch(/return null;/);
  });
});
