import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promptHiddenSecret } from "./hiddenSecret.js";

describe("promptHiddenSecret off a tty", () => {
  test("takes the first line of what stdin holds", async () => {
    expect(await promptHiddenSecret("x", () => "  tok-1  \nsecond\n")).toBe("tok-1");
  });

  test("keepSpaces drops the line ending and nothing else", async () => {
    expect(await promptHiddenSecret("x", () => "  pw  \nsecond\n", { keepSpaces: true })).toBe("  pw  ");
    expect(await promptHiddenSecret("x", () => "  pw  \r\n", { keepSpaces: true })).toBe("  pw  ");
  });

  test("at the terminal the typed value keeps its spaces under keepSpaces, and is trimmed otherwise", async () => {
    const stdin = process.stdin as unknown as { isTTY?: boolean; setRawMode?: (m: boolean) => void };
    const before = { isTTY: Object.getOwnPropertyDescriptor(stdin, "isTTY"), setRawMode: stdin.setRawMode };
    const write = process.stdout.write;
    Object.defineProperty(stdin, "isTTY", { value: true, configurable: true });
    stdin.setRawMode = () => {};
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      for (const [opts, expected] of [[{ keepSpaces: true }, " pw "], [{}, "pw"]] as const) {
        const pending = promptHiddenSecret("p", undefined, opts);
        process.stdin.emit("data", Buffer.from(" pw \n"));
        expect(await pending).toBe(expected);
      }
    } finally {
      process.stdout.write = write;
      stdin.setRawMode = before.setRawMode;
      if (before.isTTY) Object.defineProperty(stdin, "isTTY", before.isTTY);
      else delete stdin.isTTY;
    }
  });

  test("reads a secret redirected from a file (< key), as the CLI does", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hidden-secret-"));
    const key = path.join(dir, "key");
    fs.writeFileSync(key, "cc_tok_file\n");
    const script = path.join(dir, "read.ts");
    fs.writeFileSync(script, `import { promptHiddenSecret } from ${JSON.stringify(path.join(import.meta.dir, "hiddenSecret.ts"))};\nprocess.stdin.on("data", () => {});\nprocess.stdout.write(await promptHiddenSecret("p"));\n`);
    const fd = fs.openSync(key, "r");
    const out = Bun.spawnSync(["bun", script], { stdin: fd, stdout: "pipe", stderr: "pipe" });
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(out.stdout.toString()).toBe("cc_tok_file");
  });
});
