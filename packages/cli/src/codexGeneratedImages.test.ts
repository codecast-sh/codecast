import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MAX_IMAGE_SIZE } from "@codecast/shared/files";
import { threadItemToMessage, threadItemsToMessages, type ThreadItem } from "./codexAppServer.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-generated-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const result = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const savedPath = path.join(dir, "exec-1.png");
fs.writeFileSync(savedPath, Buffer.from(result, "base64"));
const generation = (fields: Record<string, unknown>) =>
  ({ type: "imageGeneration", id: "exec-1", status: "completed", ...fields }) as ThreadItem;

describe("a picture Codex generated", () => {
  test("shows as the saved picture, never as its bytes in text", () => {
    const item = generation({ result, savedPath });
    for (const message of [threadItemToMessage(item, 123)!, threadItemsToMessages([item])[0]]) {
      expect(message.uuid).toBe("exec-1");
      expect(message.content).toBe("");
      expect(message.images).toEqual([{ mediaType: "image/png", localPath: savedPath }]);
      expect(JSON.stringify(message)).not.toContain(result);
    }
  });

  test("sends the bytes as an image when this machine has no usable file", () => {
    const oversized = path.join(dir, "big.png");
    fs.writeFileSync(oversized, "");
    fs.truncateSync(oversized, MAX_IMAGE_SIZE + 1);
    // A link to itself makes stat throw (ELOOP), as a folder this process may not read does (EACCES), root or not.
    const unreadable = path.join(dir, "loop.png");
    fs.symlinkSync(unreadable, unreadable);
    for (const unusable of [undefined, null, "/not/on/this/machine.png", dir, oversized, unreadable]) {
      const message = threadItemToMessage(generation({ result, savedPath: unusable }))!;
      expect(message.content).toBe("");
      expect(message.images).toEqual([{ mediaType: "image/png", data: result }]);
    }
  });

  test("a generation with no picture adds no message", () => {
    expect(threadItemToMessage(generation({ status: "failed", result: "" }))).toBeNull();
    expect(threadItemsToMessages([generation({ fileId: "file-1" })])).toEqual([]);
  });
});
