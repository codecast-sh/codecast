#!/usr/bin/env bun
// Upload files to R2 with Bun's own S3 client, so a release needs no `aws` CLI. On a Mac, Homebrew's awscli runs on
// Homebrew's Python, whose pyexpat stops loading when macOS ships an older libexpat (macOS 26.2 with python@3.14.7:
// "Symbol not found: _XML_SetAllocTrackerActivationThreshold"), and every cut on the signing Mac failed at its staging
// upload (dp-6136, dp-6139).
//
//   bun r2-put.ts <bucket> <key>=<file> [<key>=<file> ...] [--if-absent | --zstd]
//
// Credentials and endpoint come from AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and R2_ENDPOINT. Files go up in parallel
// as application/octet-stream. --if-absent leaves an object that already exists with the file's size as it is and
// refuses one with another size (a content-addressed key, such as imsg/<sha256>/imsg, is never overwritten).
// Compress off the event loop so the two staging files can overlap preparation and upload.
// Level 9 keeps the pair about 9 MB smaller on the signing Mac's uplink (ct-116620).

import { S3Client } from "bun";

const args = process.argv.slice(2);
const ifAbsent = args.includes("--if-absent");
const zstd = args.includes("--zstd");
const [bucket, ...pairs] = args.filter((a) => a !== "--if-absent" && a !== "--zstd");
const endpoint = process.env.R2_ENDPOINT;
const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
if (!bucket || pairs.length === 0 || pairs.some((p) => !/^[^=]+=.+/.test(p)) || (ifAbsent && zstd) || (zstd && pairs.some((p) => !p.slice(0, p.indexOf("=")).endsWith(".zst")))) {
  console.error("usage: r2-put.ts <bucket> <key>=<file> [<key>=<file> ...] [--if-absent | --zstd]  (--zstd keys end in .zst)");
  process.exit(2);
}
if (!endpoint || !accessKeyId || !secretAccessKey) {
  console.error("r2-put.ts needs R2_ENDPOINT, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  process.exit(2);
}

const s3 = new S3Client({ bucket, endpoint, accessKeyId, secretAccessKey, region: "auto" });

async function put(key: string, file: string): Promise<string> {
  const local = Bun.file(file);
  if (!(await local.exists())) throw new Error(`${file} does not exist`);
  const remote = s3.file(key);
  if (ifAbsent && (await remote.exists())) {
    const { size } = await remote.stat();
    if (size !== local.size) throw new Error(`${key} already exists with ${size} bytes, expected ${local.size}; refusing to overwrite it`);
    return `${key} already uploaded, left as is`;
  }
  const started = Date.now();
  const body = zstd ? await Bun.zstdCompress(await local.bytes(), { level: 9 }) : local;
  const t = Date.now();
  await remote.write(body, { type: "application/octet-stream" });
  const size = zstd ? `${(body as Uint8Array).length} bytes from ${local.size}, prepared in ${((t - started) / 1000).toFixed(1)}s` : `${local.size} bytes`;
  return `uploaded ${key} (${size}, transferred in ${((Date.now() - t) / 1000).toFixed(1)}s)`;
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
