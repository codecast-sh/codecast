import { expect, test } from "bun:test";
import manifest from "../package.json";

// A setting without a scope can be set by the opened folder's own
// .vscode/settings.json, so one that names a program would let a repository
// choose what runs. Every setting that is not a plain switch belongs to the
// person's machine.
test("a folder's own settings never choose what the extension runs", () => {
  for (const [key, setting] of Object.entries(manifest.contributes.configuration.properties)) {
    if (setting.type !== "boolean") expect([key, (setting as { scope?: string }).scope]).toEqual([key, "machine"]);
  }
  expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
});
