import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CastFlowBlock } from "./CastFlowBlock";

test("collapsed dry runs keep shell output behind the row even on failure", () => {
  const args = "--dry-run";
  for (const isError of [true, false]) {
    const output = isError ? "Exit code 137\nrefs/heads/main" : "Nothing started (--dry-run).";
    const html = renderToStaticMarkup(
      <CastFlowBlock subcommand="run" args={args} rawCmd={`cast flow run ${args}`} output={output} isError={isError} />,
    );
    expect(html.includes("failed")).toBe(isError);
    expect(html).not.toContain("<pre");
    expect(html).not.toContain(output);
  }
});
