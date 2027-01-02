import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { adoptFeatureSwitches, featureSwitches } from "./features";

test("a laptop that has not decided on texting leaves the host's own answer, and its no reaches the host", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-features-"));
  const file = path.join(home, ".codecast", "config.json");
  const texting = () => JSON.parse(fs.readFileSync(file, "utf-8")).texting_enabled;
  try {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ texting_enabled: true, memory_enabled: true }));
    adoptFeatureSwitches(home, featureSwitches({ memory_enabled: true }));
    expect(texting()).toBe(true);
    adoptFeatureSwitches(home, featureSwitches({ memory_enabled: true, texting_enabled: false }));
    expect(texting()).toBe(false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
