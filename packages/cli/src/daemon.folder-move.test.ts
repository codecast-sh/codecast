// A folder move (ct-103570) kills a session and resumes it with a new
// project_path and force_reconstitute. A kill keeps a Claude SDK session's
// binding, and the resume's SDK fast path restarts the host from the
// binding's saved folder, so these guard that a move drops the binding first.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeSdkBackend, resumeLeavesSdkFolder, type ClaudeSdkBackendDeps } from "./claudeSdk/backend";
import { strictStub } from "./test-helpers/strictStub";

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

describe("ClaudeSdkBackend.ownsIn", () => {
  const SID = "0b5e2a4c-7d1f-4c3a-9e8b-2f6d1a9c4e70";
  // A backend that loads one saved binding in oldDir, as a daemon restart would; only `log` may be called.
  const backendWithBinding = () => {
    const hostDir = fs.mkdtempSync(path.join(tmp, "hosts-"));
    fs.writeFileSync(path.join(hostDir, "conversations.json"), JSON.stringify({ conv1: { sessionId: SID, hostId: SID, spec: { cwd: oldDir } } }));
    return new ClaudeSdkBackend(strictStub<ClaudeSdkBackendDeps>("sdk deps", { log: () => {} }), hostDir, { noLaunchd: true });
  };

  test("a plain restart, or a rebuild in the same folder, keeps it on the SDK", async () => {
    const backend = backendWithBinding();
    expect(await backend.ownsIn("conv1", newDir, false)).toBe(true);
    expect(await backend.ownsIn("conv1", path.join(tmp, "link"), true)).toBe(true);
    expect(backend.owns("conv1")).toBe(true);
  });

  test("a rebuild into another folder drops the binding, so the resume rebuilds it there", async () => {
    const backend = backendWithBinding();
    expect(await backend.ownsIn("conv1", newDir, true)).toBe(false);
    expect(backend.owns("conv1")).toBe(false);
  });

  test("a conversation it doesn't own stays not owned", async () => {
    expect(await backendWithBinding().ownsIn("conv2", newDir, true)).toBe(false);
  });
});

describe("the daemon's hooks", () => {
  const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");

  test("the resume's SDK fast path asks ownsIn with the resume's folder", () => {
    expect(src).toContain("claudeSdkBackend && await claudeSdkBackend.ownsIn(conversationId, parsed.project_path, parsed.force_reconstitute === true)");
  });

  test("drift is noted for main Claude and Codex sessions only", () => {
    expect(src).toContain("if (!subagentTranscript) { tryRegisterSessionProcess(sessionId, \"claude\"); if (conversationId) syncService.noteFolderDrift(");
    expect(src).toContain("if (conversationId && !nativeParentSessionId) syncService.noteFolderDrift(");
  });
});
