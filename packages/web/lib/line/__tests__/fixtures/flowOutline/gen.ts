// Regenerates the JSON beside each .cast here with the CLI's own parser, as a checkout reports its flows
// (cli workflow/repoFlowsReport.ts): bun packages/web/lib/line/__tests__/fixtures/flowOutline/gen.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { flowSnapshot } from "../../../../../../cli/src/workflow/shippedFlows";
const dir = import.meta.dir;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".cast"))) {
  const file = path.join(dir, f);
  const snap = flowSnapshot(f.replace(/\.cast$/, ""), fs.readFileSync(file, "utf-8"), "repo", file, {}, { words: true });
  fs.writeFileSync(file.replace(/\.cast$/, ".json"), `${JSON.stringify({ slug: snap.slug, label: snap.label, description: snap.description, nodes: snap.nodes, edges: snap.edges }, null, 1)}\n`);
}
process.exit(0);
