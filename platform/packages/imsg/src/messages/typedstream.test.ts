import { describe, expect, test } from "bun:test";
import { decodeAttributedBody } from "./typedstream";

/** A real archive, made by Foundation's NSArchiver on this machine. */
function archive(text: string): Uint8Array {
  const swift = `import Foundation
let s = NSAttributedString(string: ProcessInfo.processInfo.environment["TEXT"]!)
FileHandle.standardOutput.write(NSArchiver.archivedData(withRootObject: s))`;
  const proc = Bun.spawnSync(["swift", "-e", swift], { stdout: "pipe", stderr: "pipe", env: { ...process.env, TEXT: text } });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return new Uint8Array(proc.stdout);
}

// Each archive shells out to swift, which takes seconds on a busy machine.
// NSArchiver exists only in Apple's Foundation, so archive-backed cases run on macOS.
const archived = test.skipIf(process.platform !== "darwin");

describe("decodeAttributedBody", () => {
  archived("short text", () => expect(decodeAttributedBody(archive("hi there"))).toBe("hi there"), 60_000);
  archived("unicode", () => expect(decodeAttributedBody(archive("héllo wörld 👋 — ok"))).toBe("héllo wörld 👋 — ok"), 60_000);
  archived("long text takes the two byte length", () => {
    const long = "word ".repeat(80).trim();
    expect(decodeAttributedBody(archive(long))).toBe(long);
  }, 60_000);
  archived("very long text takes the four byte length", () => {
    const long = "x".repeat(70_000);
    expect(decodeAttributedBody(archive(long))).toBe(long);
  }, 60_000);
  test("empty and garbage are null", () => {
    expect(decodeAttributedBody(null)).toBeNull();
    expect(decodeAttributedBody(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});
