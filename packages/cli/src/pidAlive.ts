// The one answer to "is this pid a live process?". Signal 0 delivers nothing
// and only checks: no error means alive, EPERM (or EACCES) means alive under
// another user, anything else means gone. A leaf on purpose (no imports), so
// the daemon and the lazily loaded commands can all share it. isPidAliveStrict
// throws on an unexpected probe error instead.

export function isPidAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES";
  }
}

/** The same answer, but a probe that fails for a reason other than "gone" or
 *  "not yours" is thrown: stopChrome must not read a failed probe as an exit,
 *  and lockFile.ts must not read one as a dead holder. */
export function isPidAliveStrict(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM" || code === "EACCES") return true;
    throw err;
  }
}
