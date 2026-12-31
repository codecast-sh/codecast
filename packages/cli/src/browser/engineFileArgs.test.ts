import { expect, test } from "bun:test";
import { absoluteFileArgs } from "./engineFileArgs.js";

const resolved = (command: string) => absoluteFileArgs(command.split(" "), "/work").join(" ");

test.each([
  ["upload #file a.pdf ../b.png /abs/c.txt", "upload #file /work/a.pdf /b.png /abs/c.txt"],
  ["download @e3 out.bin", "download @e3 /work/out.bin"],
  ["pdf --timeout 5000 page.pdf", "pdf --timeout 5000 /work/page.pdf"],
  ["--session s pdf page.pdf", "--session s pdf /work/page.pdf"],
  ["screenshot shot.png --full", "screenshot /work/shot.png --full"],
  ["screenshot #main shot", "screenshot #main /work/shot"],
  ["screenshot shots/one", "screenshot /work/shots/one"],
  ["screenshot ./one", "screenshot /work/one"],
  ["network har stop run.har", "network har stop /work/run.har"],
  ["trace stop t.json", "trace stop /work/t.json"],
  ["profiler stop p.json", "profiler stop /work/p.json"],
  ["record start demo.webm https://example.com", "record start /work/demo.webm https://example.com"],
  ["state save auth.json", "state save /work/auth.json"],
  ["diff screenshot --baseline before.png -o diff.png", "diff screenshot --baseline /work/before.png -o /work/diff.png"],
  ["cookies set --curl jar.txt", "cookies set --curl /work/jar.txt"],
  ["open https://example.com --state=auth.json", "open https://example.com --state=/work/auth.json"],
])("%s", (command, expected) => expect(resolved(command)).toBe(expected));

test.each([
  "open example.com",
  "click #save",
  "fill #name report.pdf",
  "screenshot #main",
  "screenshot .card/x",
  "screenshot one",
  "screenshot",
  "network har start",
  "network requests --filter api.har",
  "wait --download --timeout 5000",
  "cookies set id abc --path api",
  "upload #file ~/a.pdf",
])("%s stays as typed", (command) => expect(resolved(command)).toBe(command));

test("each step of a batch has its own files made absolute, and the others stay as typed", () => {
  const steps = ["pdf 'my page.pdf'", "screenshot z.png", "fill #n 'x y'", "record start v.webm https://x.test/?a=1&b=2"];
  expect(absoluteFileArgs(["batch", "--bail", ...steps], "/work")).toEqual([
    "batch", "--bail", "pdf '/work/my page.pdf'", "screenshot /work/z.png", "fill #n 'x y'", "record start /work/v.webm 'https://x.test/?a=1&b=2'",
  ]);
});
