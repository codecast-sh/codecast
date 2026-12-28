// A sudo that gives no rights: it runs the command as the test's own user and leaves out what that user may not read, so
// reading every process works as it does for root on a machine with nobody else's. The real one is never asked.
import * as fs from "node:fs";
import * as path from "node:path";

/** Returns the PATH with the stand-in first. `refuses`: as on a machine where sudo wants a password. */
export function fakeSudo(root: string, refuses = false): string {
  const bin = path.join(root, refuses ? "no-sudo" : "sudo-bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "sudo"), refuses
    ? "#!/bin/bash\necho 'sudo: a password is required' >&2\nexit 1\n"
    : "#!/bin/bash\n[ \"$1\" = -n ] || exit 9\nshift\n\"$@\" 2> >(grep -v 'Permission denied' >&2)\n", { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}
