// A dry run's row: one line above its card, the raw output behind the row's click.
// Run: bun test components/conversation/blocks/CastFlowBlock.test.tsx
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CastFlowBlock } from "./CastFlowBlock";

const ran = "Change: Drive → Deploy\non branch fix-sum, bound to a new task\nruns on this machine\nnot checked, since only a start can tell:\nNothing started (--dry-run).";
const draw = (rawCmd: string, output: string, isError = false) =>
  renderToStaticMarkup(<CastFlowBlock subcommand="run" args="change --dry-run" rawCmd={rawCmd} output={output} isError={isError} />);

test("a dry run says one line and keeps its output closed", () => {
  const html = draw("cast flow run change --dry-run", ran);
  expect(html).toContain("branch fix-sum · this machine · nothing started");
  expect(html).not.toContain("<pre");
  expect(html).not.toContain("data-cast-beside");
});

test("a call with several cast commands counts the others and keeps their output closed, failed or not", () => {
  for (const failed of [false, true]) {
    const html = draw("cast flow run change --dry-run; cast flow run change --dry-run; cast flow show --library", `${ran}\n${ran}\nerror: unknown option`, failed);
    expect(html).toContain('data-cast-beside="2"');
    expect(html).not.toContain("unknown option");
  }
});

test("a refused dry run reads failed and keeps its output closed too", () => {
  const html = draw("cast flow run change --dry-run", `${ran}\nfeature is checked out in another worktree`, true);
  expect(html).toContain("failed");
  expect(html).not.toContain("<pre");
  expect(html).not.toContain("checked out in another worktree");
});

test("a dry run of the default flow, named nowhere, still says it is one", () => {
  const html = renderToStaticMarkup(<CastFlowBlock subcommand="run" args="--dry-run" rawCmd="cast flow run --dry-run" output="refs/heads/main" isError />);
  expect(html).toContain(">dry run<");
});

test("a first dry run refused before its plan never borrows the next one's branch", () => {
  const html = draw("cast flow run change --branch gone --dry-run; cast flow run change --branch fix-sum --dry-run", `✗ change does not run\n${ran}`);
  expect(html).toContain(">nothing started<");
  expect(html).not.toContain("fix-sum");
});
