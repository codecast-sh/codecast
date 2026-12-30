// What the named runs of run.sh share: a private file read safely, and one call whose arguments go in the request body,
// never in an argument (the process list, the access log).
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/** The text of a regular file of the caller's own with mode 600. Anything else goes to `stop`. */
export function privateFile(file, most, stop) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    stop("the file cannot be opened");
  }
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) stop("the file must be a regular file of your own with mode 600");
  if (stat.size > most) stop("the file is too long");
  const text = readFileSync(fd, "utf-8");
  closeSync(fd);
  return text;
}

/** Calls a function on production and returns its value. `why` picks what may be shown of a failed call's message, which
 *  can quote the arguments; without it only the status is shown. */
export async function call(kind, path, args, { stop, unread, wait_ms = 30_000, why = () => "" }) {
  const { CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key } = process.env;
  if (!url || !key) stop("no server or key to call with");
  let res, body;
  try {
    res = await fetch(`${url.replace(/\/+$/, "")}/api/${kind}`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Convex ${key}` },
      body: JSON.stringify({ path, args, format: "json" }),
      signal: AbortSignal.timeout(wait_ms),
    });
    body = await res.json();
  } catch {
    stop(unread);
  }
  if (!res.ok || body?.status !== "success") stop(`the call failed (HTTP ${res.status})${why(String(body?.errorMessage ?? ""))}`);
  return body.value;
}
