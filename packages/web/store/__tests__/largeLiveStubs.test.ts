// A board, sheet or dashboard made here lives under a placeholder id until the
// server has made its doc (components/live/liveStubDocs.ts). Both paths out of
// that walk liveElements: dropping the placeholder's rows, and finding, after a
// reload, which cached rows belong to one. On a collection registered `large`
// the top-level keys are shard names, so each path must go through the engine's
// accessors (ct-119150). As in largeCollectionLocks.test.ts, the registry is
// read once, so every run is a process of its own and both shapes must agree.
import { expect, test } from "bun:test";
import path from "node:path";

const SCRIPT = path.join(import.meta.dir, "fixtures", "largeLiveStubs.ts");

async function run(shape: string, which: string): Promise<any> {
  const child = Bun.spawn(["bun", SCRIPT, shape, which], { cwd: path.join(import.meta.dir, "..", ".."), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const line = out.split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error(`${shape} ${which}: no result\n${err.slice(-3000)}`);
  return JSON.parse(line.slice("RESULT ".length));
}

for (const shape of ["flat", "large"]) {
  test(`${shape}: a dropped placeholder takes its own rows and nobody else's`, async () => {
    expect(await run(shape, "drop")).toEqual({
      sharded: shape === "large",
      before: 41,
      after: 0,
      near: 1,
      other: 2,
      keptIdentity: true,
      docs: [false, true],
    });
  });

  test(`${shape}: after a reload a placeholder is matched to its real doc and its elements go out there`, async () => {
    expect(await run(shape, "reload")).toEqual({
      sharded: shape === "large",
      idleReads: 0,
      waiting: { stub: 41, real: 0, sent: 0 },
      stub: 0,
      near: 1,
      real: 41,
      value: 7,
      sent: [["k17realaaaaaaaaaaaaaaaaaaaaaaaaa", "main", 40], ["k17realaaaaaaaaaaaaaaaaaaaaaaaaa", "comments", 1]],
    });
  });
}
