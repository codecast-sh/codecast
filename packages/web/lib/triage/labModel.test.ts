import { describe, expect, test } from "bun:test";
import { triageSectionOf } from "@codecast/shared/contracts/triage";
import { LAB_DEFAULTS, LAB_SCENARIOS, runLab } from "./labModel";

const NOW = Date.UTC(2026, 10, 25, 12);

describe("triage lab scenarios", () => {
  for (const sc of LAB_SCENARIOS) {
    test(sc.title, () => {
      const { triage } = runLab({ ...LAB_DEFAULTS, ...sc.facts }, NOW);
      expect(triage.reason).toBe(sc.expect);
      if (sc.expectSection !== undefined) expect(triageSectionOf(triage)).toBe(sc.expectSection);
    });
  }
});
