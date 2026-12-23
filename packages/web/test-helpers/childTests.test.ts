import { expect, test } from "bun:test";
import { expectChildTestsPassed, failedChecks } from "./childTests";

const red = `
error: a warning the page logged
(pass) a test that passes [2.00ms]
1 | expect(rows).toBe(22);
error: expect(received).toBe(expected)

Expected: 22
Received: 0

      at <anonymous> (/repo/fixtures/rows.tsx:209:34)
      at later (/repo/node_modules/react/index.js:1:1)
(fail) reads every row [812.40ms]
error: boom
      at <anonymous> (/repo/fixtures/rows.tsx:230:5)
(fail) opens [1.1ms]
{
  inner: {
    error: "DatabaseClosedError: MissingAPIError",
  },
}
error: a failure the page logged
      at <anonymous> (/repo/store/cache.ts:46:21)
(fail) scrolls [50.76ms]
  ^ this test timed out after 50ms.

 1 pass
 3 fail
`;

test("a child's failure names each failed test, its check and the line", () => {
  expect(failedChecks(red)).toEqual([
    "reads every row: expect(received).toBe(expected); Expected: 22; Received: 0; at rows.tsx:209:34",
    "opens: boom; at rows.tsx:230:5",
    // Bun prints no error for a timeout; the logged ones are not its cause.
    "scrolls: this test timed out after 50ms.",
  ]);
  const message = (run: Parameters<typeof expectChildTestsPassed>[0], count: number) => {
    try { expectChildTestsPassed(run, count); return null; } catch (error) { return (error as Error).message; }
  };
  expect(message({ code: 1, stdout: "", stderr: red }, 3)?.split("\n")[0]).toStartWith("reads every row: ");
  // The whole output follows, for what the first line leaves out.
  expect(message({ code: 1, stdout: "", stderr: red }, 3)).toContain("a warning the page logged");
  // Killed before it reported, or a test that went missing.
  expect(message({ code: 137, stdout: "", stderr: "" }, 3)?.split("\n")[0]).toBe("exit code 137, 0 of 3 tests passed");
  expect(message({ code: 0, stdout: "", stderr: " 2 pass\n 0 fail" }, 3)?.split("\n")[0]).toBe("exit code 0, 2 of 3 tests passed");
  expect(message({ code: 0, stdout: "", stderr: " 3 pass\n 0 fail" }, 3)).toBeNull();
});
