// A folder move (ct-103570) kills a session and resumes it with a new
// project_path and force_reconstitute. A kill keeps a Claude SDK session's
// binding, and the resume's SDK fast path restarts the host from the
// binding's saved folder, so these guard that a move drops the binding first.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resumeLeavesSdkFolder } from "./claudeSdk/backend";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdk-move-")));
const oldDir = path.join(tmp, "team-app");
const newDir = path.join(tmp, "sit");
fs.mkdirSync(oldDir);
fs.mkdirSync(newDir);
fs.symlinkSync(oldDir, path.join(tmp, "link"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("resumeLeavesSdkFolder", () => {
  test("a rebuild into another folder leaves the binding's folder", () => {
    expect(resumeLeavesSdkFolder(oldDir, newDir, true)).toBe(true);
  });

  test("a plain restart, the same folder, or one spelled through a symlink keeps the binding", () => {
    expect(resumeLeavesSdkFolder(oldDir, newDir, false)).toBe(false);
    expect(resumeLeavesSdkFolder(oldDir, oldDir, true)).toBe(false);
    expect(resumeLeavesSdkFolder(oldDir, path.join(tmp, "link"), true)).toBe(false);
    expect(resumeLeavesSdkFolder(oldDir, undefined, true)).toBe(false);
    expect(resumeLeavesSdkFolder(undefined, newDir, true)).toBe(false);
  });
});

describe("resume_session in the daemon", () => {
  const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
  const resume = src.slice(src.indexOf('case "resume_session": {'));

  test("a move forgets the SDK binding before the SDK fast path can restart it in the old folder", () => {
    const check = resume.indexOf("resumeLeavesSdkFolder(claudeSdkBackend.specFor(conversationId)?.cwd, parsed.project_path, parsed.force_reconstitute === true)");
    const fastPath = resume.indexOf("const client = await claudeSdkBackend.ensure(conversationId, { userInitiated: true });");
    expect(check).toBeGreaterThan(-1);
    expect(fastPath).toBeGreaterThan(check);
    expect(resume.slice(check, fastPath)).toContain("claudeSdkBackend.stop(conversationId, { forget: true })");
  });

  test("drift is noted for main Claude and Codex sessions only", () => {
    expect(src).toContain("if (!subagentTranscript && conversationId) noteFolderDrift(syncService, sessionId, conversationId, projectPath, messages);");
    expect(src).toMatch(/if \(conversationId && !nativeParentSessionId && codexOwnDir\) noteFolderDrift\(/);
  });
});
