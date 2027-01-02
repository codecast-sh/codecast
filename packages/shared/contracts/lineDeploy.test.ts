// A failed deploy step names its cause on one line (deployCauseLine), and a deploy note's headline is that line.
import { describe, expect, test } from "bun:test";
import { sendResourceFailure, deployCauseLine, deployNoteHeadline } from "./lineDeploy";

// An OTA send that failed on the sending machine's setup: the cause sits under a wall of npm warnings and a stack.
const EAS_LOG = [
  "npm warn deprecated uuid@8.3.2: uuid@10 and below is no longer supported.",
  "npm warn deprecated glob@10.5.0: Old versions of glob are not supported.",
  "Either log in with eas login or set the EXPO_TOKEN environment variable if you're using EAS CLI on CI",
  "    Error: channel:list command failed.",
  "<anonymous_script>:1",
  "An Expo user account is required to proceed.",
  "^",
  "",
  "SyntaxError: Unexpected token 'A', \"An Expo us\"... is not valid JSON",
  "    at JSON.parse (<anonymous>)",
  "    at process.processTicksAndRejections (node:internal/process/task_queues:90:21)",
  "",
  "Node.js v24.15.0",
  "exited 1",
].join("\n");

describe("deployCauseLine", () => {
  test("the cause line nearest the end wins over warnings, error banners and frames", () => {
    expect(deployCauseLine(EAS_LOG)).toBe("An Expo user account is required to proceed.");
  });

  test("an error early in a long log does not beat the one the step failed on", () => {
    expect(deployCauseLine("note: config not found, using defaults\nbuilding\nError: notarize failed for app.dmg\nexited 1")).toBe("Error: notarize failed for app.dmg");
  });

  test("a wrapper's line that only says what it ran failed is passed over", () => {
    const log = ["  ⨯ The specified item could not be found in the keychain.", "    at signApp (x.js:1:1)", "npm error Lifecycle script `build` failed with error:", "npm error code 1", "npm error command failed", "error: script \"build\" exited with code 1", "exited 1"].join("\n");
    expect(deployCauseLine(log)).toBe("⨯ The specified item could not be found in the keychain.");
  });

  test("with no cause line, the last line that is no warning or frame", () => {
    expect(deployCauseLine("building\nnpm warn old\nError: notarize failed for app.dmg\n    at sign (x.js:1:1)\nnpm error code 1\nexited 1")).toBe("Error: notarize failed for app.dmg");
    expect(deployCauseLine("Waiting for the CLI release in flight (runs 12)\nnpm warn x\nexited 1")).toBe("Waiting for the CLI release in flight (runs 12)");
    expect(deployCauseLine("npm warn x\n    at y (z.js:1:1)\nexited 1")).toBeNull();
    expect(deployCauseLine("")).toBeNull();
  });

  test("one line, cut", () => {
    const long = `Error: ${"x".repeat(400)}`;
    const cut = deployCauseLine(long)!;
    expect(cut.length).toBe(240);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("deployNoteHeadline", () => {
  test("a note written before stops named their cause reads 'Stopped at <step>: <cause>'", () => {
    expect(deployNoteHeadline(`Stopped at Send.\n${EAS_LOG}`)).toBe("Stopped at Send: An Expo user account is required to proceed.");
    expect(deployNoteHeadline("Stopped at Send.\nA cut-cli-release.yml run is already in flight: https://github.com/o/r/actions/runs/1\nexited 1")).toBe("Stopped at Send: A cut-cli-release.yml run is already in flight: https://github.com/o/r/actions/runs/1");
  });

  test("a note that names its cause already, or says nothing more, stands as its first line", () => {
    expect(deployNoteHeadline("Stopped at Send: An Expo user account is required to proceed.\nexited 1\n…")).toBe("Stopped at Send: An Expo user account is required to proceed.");
    expect(deployNoteHeadline("Stopped at Live.")).toBe("Stopped at Live.");
    // A note whose cause was cut away says no more than where it stopped, never a frame's tail.
    expect(deployNoteHeadline("Stopped at Send.\n characters cut …\np/src/notarize.js:65:7)\n    at pack (/x/packager.ts:1:2)\nnpm error Lifecycle script `build` failed with error:\nnpm error code 1\nexited 1")).toBe("Stopped at Send.");
    expect(deployNoteHeadline("dp-4 was not live within 90 minutes")).toBe("dp-4 was not live within 90 minutes");
    expect(deployNoteHeadline(null)).toBeNull();
  });
});

// ct-114502: a Gate stop whose runner's own "==> run dp-N: failed" read as the cause hid why it failed (dp-7224).
describe("a runner's wrapper lines are never the cause", () => {
  const log = [
    "ci-verdict: success, evals: failure",
    "[config] GOOGLE_CALENDAR_CLIENT_ID not set — calendar OAuth (booking, sync) will not work",
    "Deploy row 1066dc03: failed",
    "Run dp-7224 ended: failed (ci=success evals=failure deploy=skipped)",
    "==> run dp-7224: failed",
    "exited 1: ==> run dp-7224: failed",
  ].join("\n");
  test("the cause is the run's own ending, in a fresh cause line and in a note written before this", () => {
    expect(deployCauseLine(log)).toBe("Run dp-7224 ended: failed (ci=success evals=failure deploy=skipped)");
    expect(deployNoteHeadline(`Stopped at Gate: ==> run dp-7224: failed\n${log}`)).toBe("Stopped at Gate: Run dp-7224 ended: failed (ci=success evals=failure deploy=skipped)");
  });
});

test("only resource diagnostics, a failed git fetch and SIGKILL identify a stopped Send", () => {
  for (const text of ["ENOSPC: write", "printf: write error: No space left on device"]) {
    expect(sendResourceFailure(text)).toContain("ENOSPC");
  }
  for (const text of ["##[error]Process completed with exit code 137.", "Stopped at Send.\nexited 137\n", "SIGKILL (exit 137)"]) {
    expect(sendResourceFailure(text)).toBe("SIGKILL (exit 137)");
  }
  expect(sendResourceFailure("error: https://github.com/acme/app.git did not send all necessary objects")).toBe("git fetch: did not send all necessary objects");
  for (const text of ["error: lockfile had changes, but lockfile is frozen", "fatal: Not a valid commit name abc", "bundle failed", "compile error", "exited 1370", "Killed", "exit code 143"]) {
    expect(sendResourceFailure(text)).toBeNull();
  }
});
