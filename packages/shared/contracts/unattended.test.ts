import { expect, test } from "bun:test";
import { applyUnattended, unattendedGuidance } from "./unattended";

test("an unattended run pins blocked only when its work could not finish without a person", () => {
  expect(unattendedGuidance()).toContain("`--status blocked` if you could not finish or it cannot go on until a person acts. Follow-ups you suggest beyond the brief leave it done.");
});

test("the brief comes first, in its own words, and how to work follows it", () => {
  const brief = applyUnattended("Fix the intro send so it uses the address the contact asked for.", 'the "Build" step of workflow onefix');
  expect(brief.startsWith("Fix the intro send")).toBe(true);
  expect(brief.indexOf("## How to work")).toBeGreaterThan(brief.indexOf("Fix the intro send"));
  expect(brief).toContain('the "Build" step of workflow onefix');
});
