import { expect, test } from "bun:test";
import * as os from "os";
import { resumeBlocked } from "./runFailure";

const pr = { repository: "acme/app", number: 7 };
const gh = (status: number, stdout: string) => () => ({ status, stdout, stderr: "" });
const never = () => { throw new Error("asked GitHub"); };

test("GitHub is asked only for a pull request the server has no row of", () => {
  expect(resumeBlocked({}, os.tmpdir(), never)).toBeNull();
  expect(resumeBlocked({ pr }, os.tmpdir(), never)).toBeNull();
  expect(resumeBlocked({ pr, pr_unseen: true }, "/nowhere/cs-1", never)).toEqual({ why: "its checkout /nowhere/cs-1 is gone" });
});

test("only a closed pull request stops a run: Merge finishes a merged one, and one GitHub does not answer for is asked about again", () => {
  const read = (exec: any) => resumeBlocked({ pr, pr_unseen: true }, os.tmpdir(), exec)?.why;
  expect(read(gh(0, "OPEN\n"))).toBeUndefined();
  expect(read(gh(1, ""))).toBeUndefined();
  expect(read(gh(0, "CLOSED\n"))).toBe("its pull request acme/app#7 is closed");
  expect(read(gh(0, "MERGED\n"))).toBeUndefined();
});
