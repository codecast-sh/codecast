// The calls run.sh makes for its named run `row-check`. The hashes come from a
// file, one per line, and go to the server in the request body: never in an
// argument (the process list, the access log), an error or the output.
//
//   node scripts/rows-by-hash.mjs count <file> <function>            how many hashes the file holds, without a call
//   node scripts/rows-by-hash.mjs call <file> <function> <count> [confirm]
import { call, privateFile } from "./prod-call.mjs";

const KINDS = { "apiTokens:statusByHash": "query", "apiTokens:endByHash": "mutation" };
const MOST = 2;

const stop = (why) => {
  console.error(`rows-by-hash: ${why}`);
  process.exit(2);
};

/** The file's hashes. A regular file of the caller's own with mode 600, or nothing. */
function hashesIn(file) {
  const hashes = privateFile(file, 1024, stop).split("\n").filter((line) => line !== "");
  if (!hashes.every((h) => /^[0-9a-f]{64}$/.test(h))) stop("a line of the file is no hash");
  if (hashes.length < 1 || hashes.length > MOST || new Set(hashes).size !== hashes.length) stop(`the file must hold one or ${MOST} different hashes`);
  return hashes;
}

const ask = (args) => call(KINDS[fn], fn, args, { stop, unread: "no answer that could be read; a confirmed call may have gone through, so read the state again" });

const [mode, file, fn, count, word] = process.argv.slice(2);
if (!file || !Object.hasOwn(KINDS, fn ?? "") || (word !== undefined && (word !== "confirm" || KINDS[fn] !== "mutation"))) stop("see the top of this file for how to call it");
const hashes = hashesIn(file);
if (mode === "count") {
  console.log(hashes.length);
} else if (mode === "call") {
  if (String(hashes.length) !== count) stop("the file changed since it was counted");
  if (KINDS[fn] === "query") {
    // One answer per line of the file, in its order.
    for (const token_hash of hashes) console.log(JSON.stringify(await ask({ token_hash })));
  } else {
    console.log(JSON.stringify(await ask({ token_hashes: hashes, confirm: word === "confirm" })));
  }
} else stop("see the top of this file for how to call it");
