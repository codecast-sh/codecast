import { expect, test } from "bun:test";
import { bufferedWriter } from "./writer";

test("partial writes resume by byte offset without dropping text or interleaving replies", () => {
  const output: Uint8Array[] = [];
  let available = 0;
  const writer = bufferedWriter(bytes => {
    const size = Math.min(available, bytes.length);
    output.push(bytes.slice(0, size));
    available -= size;
    return size;
  });
  const first = `${"message 👋".repeat(20_000)}\n`;
  const second = "next reply\n";
  writer.push(first);
  writer.push(second);
  for (let n = 0; n < 100; n++) {
    available = 8192;
    writer.flush();
  }
  expect(Buffer.concat(output).toString()).toBe(first + second);
});
