// The desktop hands a Mac app every cookie that a page of its server answers with, on the ground that only the
// access proxy in front sets one (packages/electron/installedApps/proxyCookies.js). The day one of these sources
// sets a cookie, this goes red and somebody has to decide how the two are told apart.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..", "..");
const EDGE = "infra/artifact-edge";
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

test("nothing that answers for a page sets a cookie of its own", () => {
  const edge = readdirSync(join(ROOT, EDGE)).filter((name) => /\.(js|ts|mjs)$/.test(name)).map((name) => `${EDGE}/${name}`);
  expect(edge.length).toBeGreaterThan(0);
  for (const file of ["packages/convex/convex/artifactsHttp.ts", "packages/web/server/artifactRedirect.ts", ...edge]) {
    expect(read(file), file).not.toMatch(/set-cookie|setcookie|cookies\.set/i);
  }
  // The /cli/a/ route in http.ts hands every request to artifactHandler in artifactsHttp.ts.
  const http = read("packages/convex/convex/http.ts");
  expect(http).toMatch(/pathPrefix: "\/cli\/a\/"[^\n]*artifactHandler/);
  expect(http).not.toMatch(/set-cookie|setcookie/i);
});
