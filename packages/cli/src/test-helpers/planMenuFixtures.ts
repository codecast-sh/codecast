// The plan menus ("Ready to code?" after ExitPlanMode) that the lines of
// planMenu.ts must tell apart. None is a screen recorded from a running
// Claude Code: the binary is never run here. Their lines are the labels its
// option builder holds, read as strings out of the release binaries and, for
// 2.1.327 and 2.1.333, out of the builder's own source (mAt in the bundle):
//   - Yes, clear context (N% used) and auto-accept edits    (or "... and use auto mode", "... and bypass permissions"), only when the clear-context setting is on
//   - Yes, auto-accept edits                                  (keep context)
//   - Yes, manually approve edits                             (keep context)
//   - No, refine with Ultraplan in a cloud session            (only with Ultraplan)
//   - No, keep planning, placeholder "Tell Claude what to change"   (the line that takes words)
// 2.1.346 to 2.1.358 keep the same wording and add "Tell Claude what to change"
// as a label of its own, but hold the builder as bytecode, so the order of their
// lines is inferred: the report for #687 says 2.1.358 draws three lines with
// "Tell Claude what to change" third.
export type PlanMenuFixture = {
  name: string;
  version: string;
  rows: string[];
  /** The number of the clear context line, null when there is none. It is never pressed: on every build it also loosens permissions. */
  clear: number | null;
  /** The number each intent must press on this menu, or null when it has no line. */
  keep: number | null;
  changes: number | null;
};

const CHANGES = "Tell Claude what to change";
const OLD_CHANGES = "No, keep planning";

const menu = (name: string, version: string, rows: string[], clear: number | null, keep: number | null, changes: number | null): PlanMenuFixture =>
  ({ name, version, rows, clear, keep, changes });

export const PLAN_MENUS: PlanMenuFixture[] = [
  menu("clear context offered, default mode", "2.1.327", ["Yes, clear context (12% used) and auto-accept edits", "Yes, auto-accept edits", "Yes, manually approve edits", OLD_CHANGES], 1, 3, 4),
  menu("clear context offered, default mode, placeholder shown", "2.1.333", ["Yes, clear context (12% used) and auto-accept edits", "Yes, auto-accept edits", "Yes, manually approve edits", CHANGES], 1, 3, 4),
  menu("clear context offered, bypass permissions", "2.1.327", ["Yes, clear context (12% used) and bypass permissions", "Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session", "Yes, manually approve edits", OLD_CHANGES], 1, 3, 4),
  menu("clear context offered, auto mode", "2.1.333", ["Yes, clear context (12% used) and use auto mode", "Yes, resume auto mode", "Yes, manually approve edits", OLD_CHANGES], 1, 3, 4),
  menu("clear context offered, Ultraplan on", "2.1.333", ["Yes, clear context (12% used) and auto-accept edits", "Yes, auto-accept edits", "Yes, manually approve edits", "No, refine with Ultraplan in a cloud session", OLD_CHANGES], 1, 3, 5),
  menu("no clear context line", "2.1.327", ["Yes, auto-accept edits", "Yes, manually approve edits", OLD_CHANGES], null, 2, 3),
  menu("no clear context line, placeholder shown", "2.1.333", ["Yes, auto-accept edits", "Yes, manually approve edits", CHANGES], null, 2, 3),
  menu("three lines, no clear context (inferred)", "2.1.358", ["Yes, auto-accept edits", "Yes, manually approve edits", CHANGES], null, 2, 3),
  menu("three lines, clear context first (inferred)", "2.1.358", ["Yes, clear context (12% used) and auto-accept edits", "Yes, manually approve edits", CHANGES], 1, 2, 3),
  menu("three lines, keep context first (inferred)", "2.1.358", ["Yes, manually approve edits", "Yes, clear context (12% used) and auto-accept edits", CHANGES], 2, 1, 3),
];

/** A plan in numbered steps, the shape most plans have. */
export const numberedPlan = (steps: number) => Array.from({ length: steps }, (_, i) => ` ${i + 1}. Step ${i + 1} of the plan`);

/** The pane as Claude Code paints it: the plan, the question, the numbered lines under it. */
export function planPane(rows: string[], cursor = 0, plan = [" Fix the thing"]): string {
  return [
    "",
    " Ready to code?",
    "",
    " Here is Claude's plan:",
    "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
    ...plan,
    "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
    "",
    " Would you like to proceed?",
    "",
    ...rows.flatMap((row, i) => [
      ` ${i === cursor ? "❯" : " "} ${i + 1}. ${row}`,
      ...(/^(?:No, keep planning|Tell Claude what to change)$/.test(row) ? ["      shift+tab to approve with this feedback"] : []),
    ]),
    "",
    " ctrl-g to edit in Vim · ~/.claude/plans/fix-the-thing.md",
  ].join("\n");
}

/** Dialogs that read like the plan menu to a bare key and are not it. */
export const NOT_PLAN_MENUS: Array<{ name: string; screen: string }> = [
  {
    name: "a Bash permission prompt",
    screen: ["", " Bash command", "", "   rm -rf build", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again for: rm -rf build", "   3. No, and tell Claude what to do differently (esc)", ""].join("\n"),
  },
  {
    name: "an Edit permission prompt",
    screen: ["", " Edit file", "", " Do you want to make this edit to src/a.ts?", " ❯ 1. Yes", "   2. Yes, allow all edits during this session (shift+tab)", "   3. No, and tell Claude what to do differently (esc)", ""].join("\n"),
  },
  {
    name: "the dialog that stops an ultraplan session",
    screen: ["", " Stop ultraplan?", " This ends the cloud session.", "", " ❯ 1. No, keep planning", "   2. Yes, stop and discard plan", "", " Enter to confirm · Esc to cancel"].join("\n"),
  },
];
