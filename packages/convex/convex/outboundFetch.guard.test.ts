// Every server fetch whose address is not a literal https host, by file and by the address as the code writes it. An
// address that someone outside codecast chose (a person, a mod, a page's redirect, a stored connection) goes through
// lib/guardedFetch (guardedFetch, or fetchTargetRefusal first), which refuses a host inside our network. Anything else
// needs a line here saying why the host is ours or a vendor's, so a new computed address is a decision someone made.
// outboundHosts.guard.test.ts covers the literal hosts.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const GUARDED = "checked by lib/guardedFetch before it is called";
const BUCKET = "our own storage bucket, signed here";
const ENV = "a host this deployment's environment names";
const GITHUB = "built on api.github.com in this file";
const PAGE = "runs in the reader's browser, inside a page we serve";

/** file -> the address as written -> why it is not a stranger's. */
const ALLOWED: Record<string, Record<string, string>> = {
  "accountNotice.ts": { url: "the Resend transport hands its own api address" },
  "analytics.ts": { url: "the PostHog client's own ingest address" },
  "apns.ts": { "${apnsHost(": "Apple's two push hosts" },
  "artifactEditorPage.ts": { "${JSON.stringify(o.apiBase)}": PAGE },
  "artifactPages.ts": { "${JSON.stringify(o.apiBase)}": PAGE, "CC.apiBase+path": PAGE, "CC.metaUrl": PAGE },
  "artifactsHttp.ts": { "await r2Presign(": BUCKET },
  "assistant/incidents.ts": { "target.url": "the operator's Sentry DSN, from the environment" },
  "callFace.ts": { "${cfg.lkUrl": ENV },
  "callRecordings.ts": { "await r2Presign(": BUCKET },
  "callShareFeed.ts": { "signed.url": BUCKET },
  "capabilityCatalog.ts": { "url.toString()": "the MCP registry, a constant in shared/contracts/mcpRegistry" },
  "cloudWakeAws.ts": { "request.url": "a signed AWS EC2 address" },
  "codeComments.ts": { "githubCommentUrl(": GITHUB, url: GITHUB },
  "githubApi.ts": { url: GITHUB, commitUrl: GITHUB },
  "lib/anthropic.ts": { "${anthropicBaseUrl()}": ENV, url: "the results address Anthropic's batch API answers with" },
  "lib/castData.ts": { "urlFor()": PAGE },
  "lib/castMachineAws.ts": { "req.url": "a signed AWS EC2 address" },
  "lib/castMotion.ts": { 'new URL("cast-render/motion.json", document.baseURI).href': PAGE },
  "lib/githubRest.ts": { url: GITHUB },
  "lib/guardedFetch.ts": { "${base}?name=": "the two public DNS resolvers", url: GUARDED },
  "lib/hostPushAccess.ts": { url: "wraps the GitHub call it is handed" },
  "lib/issueEndpoint.ts": { "${req.defaultBase}": "the tracker's own api, a constant; a typed address goes through guardedRequest" },
  "lib/keyService.ts": { "https://${host}/": "AWS KMS, in the region the key's own ARN names" },
  "lib/livekitServer.ts": { "${livekitHttpBase(cfg.url)}": ENV },
  "lib/momentBody.ts": { "await r2Presign(": BUCKET },
  "lib/mp4Audio.ts": { url: BUCKET },
  "lib/openai.ts": { "${openaiBaseUrl()}": ENV },
  "lib/outboundUrlGuard.ts": { raw: "checked by outboundUrlRefusal before it is called" },
  "lib/publicFetch.ts": { url: GUARDED },
  "lib/pushRelay.ts": { "relay.liveActivityUrl": ENV },
  "lib/r2.ts": { "await r2Presign(": BUCKET, url: BUCKET, sourceUrl: "a recording's address, as Recall's own api answers it (meetingBots)" },
  "lib/replayChunks.ts": { "await r2Presign(": BUCKET },
  "lib/sharedCallMedia.ts": { src: BUCKET },
  "lib/slackFiles.ts": { url: "files.slack.com only (slackHostedUrl)" },
  "lib/speechWorker.ts": { "${url.replace(": ENV },
  "lib/tokenHttp.ts": { "req.url": GUARDED },
  "notifications.ts": { "relay.sendUrl": ENV },
  "oauthConnectors.ts": { "p.tokenUrl": "a constant per provider in this file" },
  "pageClears.ts": { "${edge}/_clear": ENV },
  "pushReceipts.ts": { "relay.receiptsUrl": ENV },
  "replaysHttp.ts": { "await r2Presign(": BUCKET },
  "sources/vendorReplay.ts": { "await r2Presign(": BUCKET },
  "whisk.ts": { "${env.siteUrl}": ENV },
};

const ROOT = import.meta.dir;
/** A call to fetch, or to a fetch handed in under one of the names this code gives one. */
const CALL = /(?<![\w.])(?:fetch|doFetch|fetchImpl|fetchFn|fetcher|(?:deps|opts|req|options)\.fetch)\(\s*/g;
/** A constant that holds a literal https address, wherever it is declared. */
const FIXED = /\bconst ([A-Z][A-Z0-9_]+)\s*(?::\s*string\s*)?=\s*["'`]https:\/\//g;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "_generated" || name === "node_modules") return [];
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.(test|testkit|testing)\.ts$/.test(name) ? [path] : [];
  });
}

/** The first argument of the call that starts at `from`, on one line. */
function firstArgument(text: string, from: number): string {
  let depth = 0;
  let at = from;
  for (; at < text.length; at++) {
    const c = text[at];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && depth-- === 0) break;
    else if (c === "," && depth === 0) break;
  }
  return text.slice(from, at).replace(/\s+/g, " ").trim().replace(/^`/, "");
}

/** The computed addresses a file fetches, as written. */
export function computedAddresses(text: string, fixed: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(CALL)) {
    const line = text.slice(text.lastIndexOf("\n", m.index) + 1, m.index);
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || /\bfunction\s+$/.test(line) || /\basync\s+$/.test(line)) continue;
    const address = firstArgument(text, m.index + m[0].length);
    if (/^["']?https:\/\/[a-z0-9.-]+/.test(address)) continue;
    const constant = /^(?:\$\{)?([A-Z][A-Z0-9_]+)\b/.exec(address)?.[1];
    if (constant && fixed.has(constant)) continue;
    out.push(address);
  }
  return out;
}

describe("server fetches to a computed address", () => {
  const files = sources(ROOT).map((path) => ({ file: relative(ROOT, path), text: readFileSync(path, "utf8") }));
  const fixed = new Set(files.flatMap(({ text }) => [...text.matchAll(FIXED)].map((m) => m[1])));

  test("each is guarded, or says whose host it is", () => {
    const unlisted = files.flatMap(({ file, text }) =>
      computedAddresses(text, fixed)
        .filter((a) => !Object.keys(ALLOWED[file] ?? {}).some((known) => (/^[\w.]+$/.test(known) ? a === known : a.startsWith(known))))
        .map((a) => `${file}: ${a}`));
    expect(unlisted).toEqual([]);
  }, 120_000);

  test("the list names nothing that is gone", () => {
    const stale = Object.entries(ALLOWED).flatMap(([file, known]) => {
      const text = files.find((f) => f.file === file)?.text;
      const used = text === undefined ? [] : computedAddresses(text, fixed);
      return Object.keys(known).filter((k) => !used.some((a) => a.startsWith(k))).map((k) => `${file}: ${k}`);
    });
    expect(stale).toEqual([]);
  }, 120_000);

  test("a file that says its address is guarded asks the guard", () => {
    for (const [file, known] of Object.entries(ALLOWED)) {
      if (!Object.values(known).includes(GUARDED)) continue;
      expect([file, /\bfetchTargetRefusal\(/.test(files.find((f) => f.file === file)!.text)]).toEqual([file, true]);
    }
  });

  test("a new computed address is seen, under every name a fetch goes by", () => {
    const seen = (code: string) => computedAddresses(code, new Set(["API"]));
    expect(seen("await fetch(args.url, { a: 1 })")).toEqual(["args.url"]);
    expect(seen("await fetchImpl(`${row.host}/x`)")).toEqual(["${row.host}/x`"]);
    expect(seen("await opts.fetch(next)")).toEqual(["next"]);
    expect(seen("await fetch(`${API}/x`); await fetch('https://api.example.com/x')")).toEqual([]);
  });
});
