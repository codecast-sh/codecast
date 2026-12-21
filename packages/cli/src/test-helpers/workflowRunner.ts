// Shared by the workflow runner's test files: a scratch directory per test, and the console captured so a run's
// output can be read back.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-test-"));
}

export function captureConsole(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const orig = { log: console.log, error: console.error };
  console.log = (...args: any[]) => logs.push(args.join(" "));
  console.error = (...args: any[]) => logs.push(args.join(" "));
  return {
    logs,
    restore() {
      console.log = orig.log;
      console.error = orig.error;
    },
  };
}
