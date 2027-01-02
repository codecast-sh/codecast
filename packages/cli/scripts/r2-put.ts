#!/usr/bin/env bun
// Upload files to R2 with Bun's own S3 client, so a release needs no `aws` CLI. On a Mac, Homebrew's awscli runs on
// Homebrew's Python, whose pyexpat stops loading when macOS ships an older libexpat (macOS 26.2 with python@3.14.7:
// "Symbol not found: _XML_SetAllocTrackerActivationThreshold"), and every cut on the signing Mac failed at its staging
// upload (dp-6136, dp-6139).
//
//   bun r2-put.ts <bucket> <key>=<file> [<key>=<file> ...] [--if-absent]
//
// Credentials and endpoint come from AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and R2_ENDPOINT. Files go up in parallel
// as application/octet-stream. --if-absent leaves an object that already exists with the file's size as it is and
// refuses one with another size (a content-addressed key, such as imsg/<sha256>/imsg, is never overwritten). A failed
// call to R2 is tried three more times with a wait before each, in place of Bun's own three at once: on Dec 31 those all
// fell in one network drop of a GitHub runner and ended a signed release.

import { S3Client } from "bun";

const args = process.argv.slice(2);
const ifAbsent = args.includes("--if-absent");
const [bucket, ...pairs] = args.filter((a) => a !== "--if-absent");
const endpoint = process.env.R2_ENDPOINT;
const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
if (!bucket || pairs.length === 0 || pairs.some((p) => !/^[^=]+=.+/.test(p))) {
  console.error("usage: r2-put.ts <bucket> <key>=<file> [<key>=<file> ...] [--if-absent]");
  process.exit(2);
}
if (!endpoint || !accessKeyId || !secretAccessKey) {
  console.error("r2-put.ts needs R2_ENDPOINT, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  process.exit(2);
}

const s3 = new S3Client({ bucket, endpoint, accessKeyId, secretAccessKey, region: "auto", retry: 0 }); // write() ignores its own `retry` for a file

/** Waits before each further try; a test shortens them. */
const WAITS_MS = (process.env.R2_PUT_WAITS_MS ?? "3000,10000,30000").split(",").map(Number);
/** An answer no further try changes. */
class Refused extends Error {}

async function put(key: string, file: string): Promise<string> {
  for (let i = 0; ; i++) {
    try {
      return await putOnce(key, file);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (err instanceof Refused || i >= WAITS_MS.length) throw new Error(`${key}: ${why}`);
      console.error(`${key}: ${why}; trying again in ${WAITS_MS[i]! / 1000}s`);
      await Bun.sleep(WAITS_MS[i]!);
    }
  }
}

async function putOnce(key: string, file: string): Promise<string> {
  const local = Bun.file(file);
  if (!(await local.exists())) throw new Refused(`${file} does not exist`);
  const remote = s3.file(key);
  if (ifAbsent && (await remote.exists())) {
    const { size } = await remote.stat();
    if (size !== local.size) throw new Refused(`already exists with ${size} bytes, expected ${local.size}; refusing to overwrite it`);
    return `${key} already uploaded, left as is`;
  }
  const started = Date.now();
  await remote.write(local, { type: "application/octet-stream" });
  return `uploaded ${key} (${local.size} bytes, transferred in ${((Date.now() - started) / 1000).toFixed(1)}s)`;
}

const results = await Promise.allSettled(pairs.map((p) => {
  const i = p.indexOf("=");
  return put(p.slice(0, i), p.slice(i + 1));
}));
let failed = false;
for (const r of results) {
  if (r.status === "fulfilled") console.log(r.value);
  else { failed = true; console.error(r.reason instanceof Error ? r.reason.message : String(r.reason)); }
}
process.exit(failed ? 1 : 0);
