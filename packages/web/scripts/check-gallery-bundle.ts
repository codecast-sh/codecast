// Refuses a gallery build (scripts/change-gallery.sh) that holds a credential, a value of this checkout's env files or a
// path of this machine, or that a published page has no room for. Prints which file and which rule, never the match.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

const dir = process.argv[2]!;
const MAX_MB = 24;
const files = (at: string): string[] => readdirSync(at).flatMap((name) => { const p = join(at, name); return statSync(p).isDirectory() ? files(p) : [p]; });

const rules: Array<[string, RegExp]> = [
  ["an API key", /\b(?:sk-[A-Za-z0-9_-]{20,}|sk_live_\w+|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w+|xox[abpr]-[\w-]{10,}|AIza[\w-]{35}|phc_\w{20,})/],
  ["a signed token", /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a Convex admin key", /\b[\w-]+\|0[0-9a-f]{60,}/],
  ["a path of this machine", new RegExp(homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))],
];

/** Every value of the env files beside the app, long enough to be told from an ordinary word. A bare address is left out:
 *  the backend's stands in the app's own source, and the page's policy (preview/changes/app.html) refuses every request. */
const BARE_ADDRESS = /^https?:\/\/[\w.-]+(?::\d+)?\/?$/;
const root = join(import.meta.dir, "../../..");
const envFiles = [root, join(root, "packages/web"), join(root, "packages/convex"), join(root, "packages/cli")]
  .flatMap((at) => readdirSync(at).filter((n) => n.startsWith(".env") && !n.endsWith(".example")).map((n) => join(at, n)));
const secrets = envFiles.flatMap((f) => readFileSync(f, "utf8").split("\n").flatMap((line) => {
  const m = /^\s*(?:export\s+)?([A-Z]\w*)\s*=\s*["']?(.*?)["']?\s*$/.exec(line);
  return m && m[2]!.length >= 12 && !BARE_ADDRESS.test(m[2]!) ? [{ name: m[1]!, value: m[2]! }] : [];
}));

const found: string[] = [];
let bytes = 0;
for (const file of files(dir)) {
  bytes += statSync(file).size;
  if (!/\.(?:js|css|html|json|svg|txt)$/.test(file)) continue;
  const text = readFileSync(file, "utf8");
  for (const [what, pattern] of rules) if (pattern.test(text)) found.push(`${relative(dir, file)}: ${what}`);
  for (const s of secrets) if (text.includes(s.value)) found.push(`${relative(dir, file)}: the value of ${s.name}`);
}
if (bytes > MAX_MB * 1048576) found.push(`${(bytes / 1048576).toFixed(1)} MB, over the ${MAX_MB} MB a published page may hold`);
if (found.length) {
  console.error(`Not published:\n  ${found.join("\n  ")}`);
  process.exit(1);
}
console.log(`Checked ${dir}: ${(bytes / 1048576).toFixed(1)} MB. Looked for ${secrets.length} env values and ${rules.length} kinds of secret; found none.`);
