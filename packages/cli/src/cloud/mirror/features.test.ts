import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { planGatedSnippets } from "../../gatedSnippets";
import { adoptFeatureSwitches, featureSwitches } from "./features";

test("texting stays each machine's own: a mirror from the laptop changes neither a host's no nor its yes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-features-"));
  const file = path.join(home, ".codecast", "config.json");
  const config = () => JSON.parse(fs.readFileSync(file, "utf-8"));
  try {
    fs.mkdirSync(path.dirname(file));
    for (const host of [true, false, undefined]) {
      for (const laptop of [true, false, undefined]) {
        fs.writeFileSync(file, JSON.stringify({ texting_enabled: host }));
        // A bundle from an older laptop may still name it.
        const sent = { ...featureSwitches({ memory_enabled: true, texting_enabled: laptop }), ...(laptop === undefined ? {} : { texting_enabled: laptop }) };
        expect(featureSwitches({ texting_enabled: laptop })).not.toHaveProperty("texting_enabled");
        expect(adoptFeatureSwitches(home, sent)).toBe(true);
        expect(config().memory_enabled).toBe(true);
        expect(config().texting_enabled).toBe(host);
        // The next heartbeat with a phone paired: only an undecided host turns it on.
        expect(planGatedSnippets({ texting: true }, { texting: true }, config()).actions)
          .toEqual(host === undefined ? [{ slug: "texting", enable: true }] : []);
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
