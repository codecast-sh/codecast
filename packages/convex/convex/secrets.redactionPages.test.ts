// The Vault redaction feed at a size Convex refuses as one array, through the route the daemon calls.
import { expect, test } from "bun:test";
import { ANA_TOKEN, api, seed, useVaultTestEnv } from "./secrets.testkit";

useVaultTestEnv();

test("a feed past Convex's 8,192-entry array limit reaches the daemon whole", async () => {
  const { t, as, ana, acme } = await seed();
  // A file counts a value per one-word line and per chunk of its text: about 6,000 each here, so only both together pass the limit.
  const lines = 4_500;
  for (const f of ["a", "b"]) {
    const content = Array.from({ length: lines }, (_, i) => `list-${f}-line-${i}-of-the-file`).join("\n");
    await as(ana).action(api.secrets.create, { name: `file-${f}`, kind: "file", payload: { filename: `${f}.md`, content }, team_id: acme });
  }
  // convex-test does not enforce the limit, so the action's own arrays are measured.
  const longest = (x: unknown): number => {
    if (!x || typeof x !== "object") return 0;
    return Object.values(x).reduce((most: number, y) => Math.max(most, longest(y)), Array.isArray(x) ? x.length : 0);
  };
  expect(longest(await t.action(api.secrets.redactionValues, { api_token: ANA_TOKEN }))).toBeLessThanOrEqual(8_192);

  const res = await t.fetch("/cli/vault/redaction-values", { method: "POST", body: JSON.stringify({ api_token: ANA_TOKEN }) });
  expect(res.status).toBe(200);
  const feed: any = await res.json();
  expect(Object.keys(feed).sort()).toEqual(["values", "version"]);
  const got = new Set(feed.values.map((v: any) => `${v.name}:${v.value}`));
  expect(got.size).toBeGreaterThan(8_192);
  for (const f of ["a", "b"]) for (const i of [0, lines - 1]) expect(got.has(`file-${f}:list-${f}-line-${i}-of-the-file`)).toBe(true);
});
