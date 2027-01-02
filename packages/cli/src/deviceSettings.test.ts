import { afterEach, expect, test } from "bun:test";
import { SNIPPET_CATALOG } from "@codecast/shared/contracts";
import type { Config } from "./config/types.js";
import { buildDeviceSettingsPayload } from "./deviceSettings.js";

const ENV = "CAST_CHANGE_CHECKS_MAX";
const before = process.env[ENV];
afterEach(() => { if (before === undefined) delete process.env[ENV]; else process.env[ENV] = before; });

test("a machine reports its two limits, none of the one included", () => {
  process.env[ENV] = "0";
  expect(buildDeviceSettingsPayload({ subagents: { per_machine: 3 } } as unknown as Config)).toMatchObject({ change_checks_per_machine: 0, subagents_per_machine: 3 });
});

test("only the features its config names are reported, by slug; without a config, nothing is", () => {
  const s = SNIPPET_CATALOG[0]!;
  const sent = buildDeviceSettingsPayload({ [s.enabledKey]: true } as unknown as Config)!;
  expect(sent.snippets).toEqual({ [s.slug]: true, ...(s.wireSlug ? { [s.wireSlug]: true } : {}) });
  expect(sent).toMatchObject({ stable_mode: "off", stable_global: false, codex_reset_credit_auto: false });
  expect(buildDeviceSettingsPayload(null)).toBeUndefined();
});
