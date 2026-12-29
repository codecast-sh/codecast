// The calls run.sh makes for its named run `row-check`. The hashes come from a
// file, one per line, and go to the server in the request body: never in an
// argument (the process list, the access log), an error or the output.
//
//   node scripts/rows-by-hash.mjs count <file> <function>            how many hashes the file holds, without a call
//   node scripts/rows-by-hash.mjs call <file> <function> <count> [confirm]
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

const KINDS = { "apiTokens:statusByHash": "query", "apiTokens:endByHash": "mutation" };
const MOST = 2;

const stop = (why) => {
  console.error(`rows-by-hash: ${why}`);
  process.exit(2);
};

/** The file's hashes. A regular file of the caller's own with mode 600, or nothing. */
function hashesIn(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    stop("the file cannot be opened");
  }
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) stop("the file must be a regular file of your own with mode 600");
  if (stat.size > 1024) stop("the file is too long");
  const hashes = readFileSync(fd, "utf-8").split("\n").filter((line) => line !== "");
  closeSync(fd);
  if (!hashes.every((h) => /^[0-9a-f]{64}$/.test(h))) stop("a line of the file is no hash");
  if (hashes.length < 1 || hashes.length > MOST || new Set(hashes).size !== hashes.length) stop(`the file must hold one or ${MOST} different hashes`);
  return hashes;
}

async function call(fn, args) {
  const { CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key } = process.env;
  if (!url || !key) stop("no server or key to call with");
  let res, body;
  try {
    res = await fetch(`${url.replace(/\/+$/, "")}/api/${KINDS[fn]}`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Convex ${key}` },
      body: JSON.stringify({ path: fn, args, format: "json" }),
      signal: AbortSignal.timeout(30_000),
    });
    body = await res.json();
  } catch {
    stop("no answer that could be read; a confirmed call may have gone through, so read the state again");
  }
  // The server's own message can quote the arguments, so only the status is shown.
  if (!res.ok || body?.status !== "success") stop(`the call failed (HTTP ${res.status})`);
  return body.value;
}

const [mode, file, fn, count, word] = process.argv.slice(2);
if (!file || !Object.hasOwn(KINDS, fn ?? "") || (word !== undefined && (word !== "confirm" || KINDS[fn] !== "mutation"))) stop("see the top of this file for how to call it");
const hashes = hashesIn(file);
if (mode === "count") {
  console.log(hashes.length);
} else if (mode === "call") {
  if (String(hashes.length) !== count) stop("the file changed since it was counted");
  if (KINDS[fn] === "query") {
    // One answer per line of the file, in its order.
    for (const token_hash of hashes) console.log(JSON.stringify(await call(fn, { token_hash })));
  } else {
    console.log(JSON.stringify(await call(fn, { token_hashes: hashes, confirm: word === "confirm" })));
  }
} else stop("see the top of this file for how to call it");
