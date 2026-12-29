// Every place the apps identify a signed-in person to telemetry builds the traits with identifyTraits, which leaves the
// address out when the person hides it. A call that hands the vendor a user object or its own traits would put it back.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const sites: Array<[string, RegExp]> = [
  ["web/src/providers.tsx", /identifyUser\(\s*id\s*,\s*identifyTraits\(/],
  ["mobile/app/_layout.tsx", /identifyUser\(\s*id\s*,\s*identifyTraits\(\{\s*\.\.\.user!?\s*,\s*hide_email:\s*hidden\s*\}\)/],
];

test("each identify call carries identifyTraits, and the mobile one carries the setting from the store", () => {
  for (const [file, shape] of sites) expect(readFileSync(join(root, file), "utf8")).toMatch(shape);
});

test("no other source identifies a person to the vendors", () => {
  const found: string[] = [];
  for (const dir of ["web/src", "web/app", "web/components", "web/hooks", "mobile/app", "mobile/components", "mobile/lib"]) {
    for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: join(root, dir) })) {
      if (/\.test\.|analytics(\.native)?\.ts$|node_modules/.test(file)) continue;
      if (/\bidentifyUser\(|posthog\.identify\(|Sentry\.setUser\(|setUser\(\{/.test(readFileSync(join(root, dir, file), "utf8"))) found.push(`${dir}/${file}`);
    }
  }
  expect(found.sort()).toEqual(["mobile/app/_layout.tsx", "web/src/providers.tsx"]);
});
