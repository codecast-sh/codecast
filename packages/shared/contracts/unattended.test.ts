import { expect, test } from "bun:test";
import { applyUnattended, unattendedGuidance } from "./unattended";

test("an unattended run pins blocked when it could not finish, a person must act, or it hands them anything", () => {
  expect(unattendedGuidance()).toContain("`--status blocked` if you could not finish, a person must act, or you offer them named work, even optional.");
});

test("the brief comes first, in its own words, and how to work follows it", () => {
  const brief = applyUnattended("Fix the intro send so it uses the address the contact asked for.", 'the "Build" step of workflow onefix');
  expect(brief.startsWith("Fix the intro send")).toBe(true);
  expect(brief.indexOf("## How to work")).toBeGreaterThan(brief.indexOf("Fix the intro send"));
  expect(brief).toContain('the "Build" step of workflow onefix');
});
