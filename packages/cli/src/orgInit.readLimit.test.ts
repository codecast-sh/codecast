import { expect, test } from "bun:test";
import { runAnalyzer, showInputs } from "./orgInitRun";
import { analysisInputsOver, bigWorkspace, TEAM } from "../../convex/convex/orgInputs.testkit";

// `cast org review` and `cast org inputs` over the real server functions, on
// an invented workspace past Convex's 100 MB read limit (ct-121353).

delete process.env.ANTHROPIC_API_KEY;

async function said(run: (deps: any) => Promise<void>, inputs: () => Promise<any>): Promise<string> {
  const log = console.log, out = process.stdout.write;
  let text = "";
  console.log = (...a: any[]) => { text += a.join(" ") + "\n"; };
  (process.stdout as any).write = (s: string) => { text += s; return true; };
  try {
    await run({
      cliPost: async (path: string) => (path === "/cli/org/analysis-inputs" ? inputs() : { proposals: [] }),
      readWorkspace: async () => ({ kind: "team", team_id: TEAM }), writeWorkspace: async () => ({ kind: "team", team_id: TEAM }),
      workspaceArgs: () => ({ team_id: TEAM }), workspaceLabel: () => "Acme", webUrl: () => "https://codecast.sh", callingSession: () => undefined, realCwd: () => "/repo",
    });
  } finally { console.log = log; process.stdout.write = out; }
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}
const overLimit = async () => (await analysisInputsOver(bigWorkspace(Date.now()))).answer;
const failed = async () => { throw new Error("Too many bytes read in a single function execution (limit: 104857600 bytes)"); };

test("cast org inputs answers on it, and says what each cap left out", async () => {
  const text = await said((d) => showInputs(d, {}), overLimit);
  expect(text).toContain("1 projects · 150 plans · 1200 open tasks");
  expect(text).toContain("cut: docs, 300 read, more left out (number not known)");
  expect(text).toContain("cut: activity of acme/growth (30 days of commits), 500 read, 200 left out");
  expect(text).not.toContain("not read:");
}, 60_000);

test("cast org review prints its instructions and the same gaps", async () => {
  const text = await said((d) => runAnalyzer(d, "review", {}), overLimit);
  expect(text).toContain("You are the Head of People for Acme.");
  expect(text).toContain("Missing from the inputs when this was written:");
  expect(text).toContain("- cut: docs, 300 read");
}, 60_000);

test("cast org review still prints its instructions when no fact could be read, and says so", async () => {
  const text = await said((d) => runAnalyzer(d, "review", {}), failed);
  expect(text).toContain("You are the Head of People for Acme.");
  expect(text).toContain("- not read: all of the inputs (Too many bytes read in a single function execution");
});
