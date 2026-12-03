import { describe, test } from "bun:test";

// ct-105171: a decision blocked by a failed CI check could not be judged in
// the app, because the Checks tab drew each check as its name, conclusion,
// time and a link out to GitHub. A failing check's row must let the reader
// get at what the check found without leaving: either the findings are on
// the row, or the row carries an in-app control (a button, or a link that
// stays in the app) that opens them. "Send to agent" does not count: it hands
// the reading to someone else.

const { renderToStaticMarkup } = await import("react-dom/server");
const { PRChecks } = await import("./PRChecks");

const NOW = 1_800_000_000_000;
const FINDING = "Slack bot job may open draft pull requests without a click";

// GitHub's check-run output and annotations for a failed security review,
// under the names GitHub gives them, so a fix that carries them through
// renders them.
const failing: any = {
  name: "security-review",
  status: "completed",
  conclusion: "failure",
  url: "https://github.com/acme/app/actions/runs/1/job/2",
  updated_at: NOW - 60_000,
  external_id: "2",
  suite_id: "1",
  output: { title: "1 finding", summary: FINDING, text: FINDING },
  annotations: [{ path: "bot/slack.ts", start_line: 12, annotation_level: "failure", message: FINDING }],
};
const passing: any = { name: "lint", status: "completed", conclusion: "success", updated_at: NOW - 60_000, external_id: "3", suite_id: "1" };

/** The markup of the row drawn for one check, found by its label. */
function rowFor(html: string, label: string): string {
  const rows = html.split(/(?=<div[^>]*class="pr-rise)/);
  const row = rows.find((r) => r.includes(`>${label}<`));
  if (!row) throw new Error(`no row for ${label}`);
  return row;
}

/** Controls on a row that keep the reader in the app: buttons, and links not opened outside. */
function inAppControls(row: string): string[] {
  const buttons = [...row.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
  const links = [...row.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]).filter((a) => !/target="_blank"|href="https?:\/\/(?:www\.)?github\.com/.test(a));
  return [...buttons, ...links].filter((c) => !/Send to agent/.test(c));
}

describe("the Checks tab lets a failing check be read in the app", () => {
  test("a failing check's row shows its findings or opens them in the app", () => {
    const html = renderToStaticMarkup(<PRChecks checks={[failing, passing]} />);
    const row = rowFor(html, "security-review");
    const findingsShown = row.includes(FINDING);
    const opensInApp = inAppControls(row).length > 0;
    if (!findingsShown && !opensInApp) {
      throw new Error(
        "The failing check's row offers no way to read what it found inside the app: " +
          "it shows no findings and its only controls are the link out to GitHub (and Send to agent).\n" + row,
      );
    }
  });
});
