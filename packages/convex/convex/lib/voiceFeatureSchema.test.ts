// The voice switches live in a leaf module so schema.ts does not grow for each one;
// the users table must still carry them, or a write of one is refused in production.
import { expect, test } from "bun:test";
import schema from "../schema";
import { voiceFeatureFields } from "./voiceFeatureSchema";

test("the users table carries the voice switches, as the leaf module defines them", () => {
  const fields = (schema.tables.users as any).validator.fields;
  for (const name of Object.keys(voiceFeatureFields)) expect(fields[name]).toBe((voiceFeatureFields as any)[name]);
  expect(Object.keys(voiceFeatureFields).sort()).toEqual(["dictation_enabled", "read_aloud", "read_aloud_replies"]);
});
