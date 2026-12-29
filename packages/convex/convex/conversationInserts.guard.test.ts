// A conversation row is born with its visibility, so every place that creates one takes it from a shared rule: the
// folder's (resolveCreationPrivacy, resolveTeamForPath), the original's for a copy (copyPrivacy, inheritedChildPrivacy),
// or private. A new insert is added here once it does.
import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

const INSERTS: Record<string, number> = {
  "anchors.ts": 1, "conversations.ts": 5, "dispatch.ts": 1, "registeredSessions.ts": 1, "spawn.ts": 1, "tasks.ts": 1, "users.ts": 1, "workflow_runs.ts": 2,
};
const VISIBILITY = /\.\.\.privacy\b|\.\.\.PRIVATE_LOCK\b|is_private: (true|isPrivate|privacy\.is_private|forkPrivacy\.is_private)\b|\.\.\.forkPrivacy\b/;
const RULE = /resolveCreationPrivacy|resolveTeamForPath|copyPrivacy|inheritedChildPrivacy|is_private: true/;

test("every conversation insert takes its visibility from a shared rule", async () => {
  const found: Record<string, number> = {};
  for await (const file of new Glob("**/*.ts").scan(import.meta.dir)) {
    if (/\.test\.ts$|\.testkit\.ts$|^_generated\/|^test[A-Z]/.test(file)) continue;
    const text = await Bun.file(join(import.meta.dir, file)).text();
    const parts = text.split(/\.insert\(\s*"conversations",/).slice(1);
    if (!parts.length) continue;
    found[file] = parts.length;
    expect(RULE.test(text), file).toBe(true);
    for (const after of parts) expect(VISIBILITY.test(after.slice(0, after.search(/\n {2,6}\}( as any)?\);/))), `${file}: an insert names no visibility`).toBe(true);
  }
  expect(found).toEqual(INSERTS);
});

test("a fork's visibility comes from copyPrivacy", async () => {
  const text = await Bun.file(join(import.meta.dir, "conversations.ts")).text();
  for (const name of ["forkConversation", "forkFromMessage"]) {
    const at = text.indexOf(`export const ${name} = `);
    expect(text.slice(at, text.indexOf("\nexport const ", at + 1)), name).toContain("copyPrivacy(");
  }
});
