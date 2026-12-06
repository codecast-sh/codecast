import { afterAll, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SEND, stageAttachment, stagingDir, targetFor } from "./send";
import { TAPBACK } from "./react";
import type { Chat } from "./archive";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-send-"));
const saved = process.env.IMSG_MESSAGES_DIR;
process.env.IMSG_MESSAGES_DIR = dir;
afterAll(() => {
  if (saved === undefined) delete process.env.IMSG_MESSAGES_DIR;
  else process.env.IMSG_MESSAGES_DIR = saved;
});

test("a file is staged under Messages' attachments folder, keeping its name", () => {
  const src = path.join(dir, "note.pdf");
  fs.writeFileSync(src, "pdf");
  const staged = stageAttachment(src);
  expect(staged.startsWith(path.join(dir, "Attachments", "imsg") + path.sep)).toBe(true);
  expect(path.basename(staged)).toBe("note.pdf");
  expect(fs.readFileSync(staged, "utf8")).toBe("pdf");
  expect(stageAttachment(src)).not.toBe(staged);
  expect(stagingDir()).toBe(path.join(dir, "Attachments", "imsg"));
  expect(() => stageAttachment(path.join(dir, "missing.pdf"))).toThrow("No such file");
});

test("a direct chat carries its address for when Messages has not loaded it; a group does not", () => {
  const base = { id: 1, handles: [], lastAt: null, unread: 0, account: null, name: null };
  const direct: Chat = { ...base, guid: "iMessage;-;+15551230001", identifier: "+15551230001", service: "iMessage", isGroup: false };
  const group: Chat = { ...base, guid: "iMessage;+;chat1", identifier: "chat1", service: "iMessage", isGroup: true };
  expect(targetFor(direct, null)).toMatchObject({ chatGuid: direct.guid, address: "+15551230001", service: "iMessage" });
  expect(targetFor(group, null)).toMatchObject({ chatGuid: group.guid, address: null });
});

test.if(process.platform === "darwin")("both AppleScripts compile", () => {
  for (const [name, script] of [["send", SEND], ["tapback", TAPBACK]] as const) {
    const file = path.join(dir, `${name}.applescript`);
    fs.writeFileSync(file, script);
    const r = Bun.spawnSync(["osacompile", "-o", path.join(dir, `${name}.scpt`), file], { stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  }
});
