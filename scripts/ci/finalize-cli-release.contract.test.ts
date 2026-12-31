import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getRequiredReleaseAssetNames } from "./verify-release-required-assets.ts";

const WORKFLOW_PATH = new URL(
  "../../.github/workflows/finalize-cli-release.yml",
  import.meta.url,
);
// Bun's YAML parser: no dependency, and the same runtime CI pins.
const workflow = Bun.YAML.parse(await Bun.file(WORKFLOW_PATH).text()) as {
  jobs: Record<string, any>;
  concurrency: { group: string; "cancel-in-progress": boolean };
};

const steps: any[] = workflow.jobs.finalize.steps;
const names: string[] = steps.map((step) => step.name ?? step.uses);
const at = (name: string) => {
  const index = names.indexOf(name);
  expect(index, `step "${name}"`).toBeGreaterThan(-1);
  return index;
};
const step = (name: string) => steps[at(name)];
/** Every shell body in the job, so a check cannot be smuggled into another step. */
const runs: { name: string; run: string }[] = steps
  .filter((s) => typeof s.run === "string")
  .map((s) => ({ name: s.name ?? s.uses, run: s.run as string }));

const DRAFT_ASSERTION = "Verify the release is still a draft";
const ASSET_CHECK = "Verify every required release asset is present";
const PUBLISH = "Publish the GitHub release";
const LATEST_JSON = "Publish latest.json last";
const NEW_TOKEN = "Get a new GitHub token";

describe("the job as a whole", () => {
  test("serializes against every other release run", () => {
    expect(workflow.concurrency.group).toBe("cli-release");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  });

  test("every shell step fails on an unset variable and a broken pipe", () => {
    for (const { name, run } of runs) {
      if (!run.includes("\n")) continue; // single command steps have no prologue
      expect(run.startsWith("set -euo pipefail\n"), `${name} prologue`).toBe(true);
    }
  });
});

describe("immutable uploads", () => {
  test("drains each batch and writes the manifest only after all binaries succeed", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-stage-"));
    try {
      const artifacts = getRequiredReleaseAssetNames();
      mkdirSync(join(dir, "cli-release"));
      for (const name of artifacts) writeFileSync(join(dir, "cli-release", name), name);
      writeFileSync(join(dir, "release-expected.json"), "{}");
      const run = (failure: string) => Bun.spawnSync(["bash", "-c", `
        stat() { wc -c < "$3"; }
        sha256sum() { echo hash; }
        aws() {
          if [[ "$1" == s3api ]]; then
            if [[ "$FAILURE" == forbidden && "$6" == */codecast-darwin-arm64 ]]; then
              echo 403 >&2
            else
              echo 404 >&2
            fi
            return 1
          fi
          [[ "$1 $2" == "s3 cp" ]] || return 1
          [[ "$3" != */"$FAILURE" ]] || return 1
          basename "$3" >> "$RUNNER_TEMP/uploads"
        }
        ${step("Stage immutable release objects").run}
      `], { env: { ...process.env, RUNNER_TEMP: dir, RELEASE_VERSION: "1.2.3", SOURCE_COMMIT: "abc",
        R2_BUCKET: "test", R2_ENDPOINT: "test", FAILURE: failure } });
      const uploads = () => readFileSync(join(dir, "uploads"), "utf8").trim().split("\n");
      for (const failure of ["forbidden", artifacts[0]!]) {
        writeFileSync(join(dir, "uploads"), "");
        expect(run(failure).exitCode).not.toBe(0);
        expect(uploads().sort()).toEqual(artifacts.slice(1, 3).sort());
      }
      writeFileSync(join(dir, "uploads"), "");
      expect(run("none").exitCode).toBe(0);
      expect(uploads().at(-1)).toBe("release.json");
      expect(uploads().slice(0, -1).sort()).toEqual([...artifacts].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe("the release is born a draft", () => {
  const create = step("Create or verify GitHub release");

  test("one GitHub snapshot verifies all five digests and rejects a changed binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-assets-"));
    try {
      mkdirSync(join(dir, "cli-release"));
      const assets = getRequiredReleaseAssetNames().map(name => {
        writeFileSync(join(dir, "cli-release", name), name);
        return { name, digest: "sha256:" + createHash("sha256").update(name).digest("hex") };
      });
      const run = () => execFileSync("bash", ["-c", `
        gh() {
          [[ "$1 $2" == "release view" ]] || return 1
          echo view >> "$RUNNER_TEMP/views"
          cat "$RUNNER_TEMP/state"
        }
        ${create.run}
      `], { env: { ...process.env, RUNNER_TEMP: dir, RELEASE_VERSION: "1.2.3", GITHUB_OUTPUT: join(dir, "output") }, stdio: "pipe" });
      writeFileSync(join(dir, "state"), JSON.stringify({ assets, isPrerelease: false }));
      run();
      expect(readFileSync(join(dir, "views"), "utf8").trim().split("\n")).toHaveLength(1);
      writeFileSync(join(dir, "cli-release", assets[4]!.name), "changed");
      expect(run).toThrow(/has digest/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  test("gh release create asks for a draft", () => {
    expect(create.run).toContain("gh release create");
    expect(create.run).toMatch(/gh release create "\$tag" "\$\{files\[@\]\}" \\\n\s*--draft\b/);
  });

  test("it publishes whether this run created the draft, for the assertion to read", () => {
    expect(create.id).toBe("github_release");
    expect(create.run).toContain('echo "created_draft=$created_draft" >> "$GITHUB_OUTPUT"');
    expect(step(DRAFT_ASSERTION).env.CREATED_DRAFT).toBe(
      "${{ steps.github_release.outputs.created_draft }}",
    );
  });

  test("every artifact list in the job opens with the five required assets", () => {
    const required = getRequiredReleaseAssetNames();
    // The R2 staging steps also carry release.json, which is an object in the
    // bucket and never a GitHub release asset.
    const alsoAllowed = ["release.json"];
    const lists = runs.filter(({ run }) => run.includes("artifacts=("));
    expect(lists.length).toBeGreaterThan(0);
    for (const { name, run } of lists) {
      const body = run.slice(run.indexOf("artifacts=(") + "artifacts=(".length);
      const listed = body
        .slice(0, body.indexOf(")"))
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      expect(listed.slice(0, required.length), `${name} artifact list`).toEqual(required);
      expect(listed.slice(required.length), `${name} extra artifacts`).toEqual(
        listed.slice(required.length).filter((extra) => alsoAllowed.includes(extra)),
      );
    }
  });
});

describe("nothing publishes the release before the checks", () => {
  test("only the publish step clears the draft flag", () => {
    const publishers = runs.filter(({ run }) => run.includes("--draft=false"));
    expect(publishers.map(({ name }) => name)).toEqual([PUBLISH]);
  });

  test("the draft assertion reads the draft-aware list and refuses a foreign publish", () => {
    const assertion = step(DRAFT_ASSERTION);
    expect(assertion.run).toContain('gh api "repos/$GITHUB_REPOSITORY/releases?per_page=100"');
    expect(assertion.run).toContain("select(.tag_name == $tag)");
    expect(assertion.run).toContain('elif [[ "$CREATED_DRAFT" == "true" ]]; then');
    expect(assertion.run).toContain("published by something else");
  });

  test("the asset check runs the tested script, not an inline reimplementation", () => {
    expect(step(ASSET_CHECK).run.trim()).toBe(
      'bun scripts/ci/verify-release-required-assets.ts "v$RELEASE_VERSION"',
    );
    expect(step(ASSET_CHECK).env.GH_TOKEN).toBe("${{ env.RELEASE_TOKEN || github.token }}");
  });

  test("the publish step converges and is not a prerelease", () => {
    const publish = step(PUBLISH).run;
    expect(publish).toContain("did not converge to a published release");
    expect(publish).toContain("unexpectedly became a prerelease");
  });
});

describe("step order", () => {
  test("draft assertion, then assets, then publish, then latest.json", () => {
    expect(at("Create or verify GitHub release")).toBeLessThan(at(DRAFT_ASSERTION));
    expect(at(DRAFT_ASSERTION)).toBeLessThan(at(ASSET_CHECK));
    expect(at(ASSET_CHECK)).toBeLessThan(at(PUBLISH));
    expect(at(PUBLISH)).toBeLessThan(at(LATEST_JSON));
  });

  test("latest.json and its signature are written by one step, after the tag", () => {
    const writers = runs.filter(({ run }) => /aws s3 (cp \S+|rm) "s3:\/\/\$R2_BUCKET\/latest\.json|put-object/.test(run));
    expect(writers.map(({ name }) => name)).toEqual([LATEST_JSON]);
    expect(at("Tag the source commit")).toBeLessThan(at(LATEST_JSON));
  });

  test("the read, the compare and both writes hold one lock on the host", () => {
    const publish = step(LATEST_JSON).run as string;
    const lock = publish.indexOf("flock 9");
    expect(publish).toContain('exec 9>"${LATEST_JSON_LOCK:-/tmp/codecast-cli-latest-json.lock}"');
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(publish.indexOf("aws s3api get-object"));
    // R2 takes the manifest only over the ETag this step read, for finalizes on other machines.
    expect(publish).toContain('guard=(--if-match "$etag")');
    // The aliases move under the same lock, only while latest.json names this release.
    const alias = steps.find((s) => s.name?.includes("legacy stable aliases")).run as string;
    expect(alias.indexOf("flock 9")).toBeGreaterThan(-1);
    expect(alias.indexOf("flock 9")).toBeLessThan(alias.indexOf("aws s3api copy-object"));
  });

  test("the signature is only written over this release's own bytes: never taken down, never put back", () => {
    // Between the manifest and its signature a client reads the new bytes under the old signature and refuses that
    // one update check (updater.ts manifest_signature_invalid), then takes them on the next. A signature saved and put
    // back could land over another release's bytes for good, so none is.
    const publish = step(LATEST_JSON).run as string;
    expect(publish).not.toContain('aws s3 rm "s3://$R2_BUCKET/latest.json.sig"');
    expect(publish).not.toContain("previous-latest.json.sig");
    expect(publish.match(/put \S+ latest\.json\.sig/g)).toEqual(['put "$local_sig" latest.json.sig', 'put "$local_sig" latest.json.sig']);
    expect(publish.indexOf('put "$local_json" latest.json')).toBeLessThan(publish.lastIndexOf('put "$local_sig" latest.json.sig'));
    // Signed before the lock is taken: the signature is over the exact bytes the publish writes.
    expect(at("Sign latest.json")).toBeLessThan(at(LATEST_JSON));
  });

  test("the public manifest is verified after it is written", () => {
    expect(at(LATEST_JSON)).toBeLessThan(at("Verify the exact public manifest and referenced bytes"));
  });
});

type PublicRelease = {
  corruptImmutable?: boolean;
  /** The CDN ends its first answer for a binary part way, as a dropped connection does. */
  cutOffOnce?: boolean;
  failAliasCopy?: boolean;
  publicVersion?: string;
  /** Whose commit the public latest.json names: the source's parent (default), a newer main commit, or one main lacks. */
  publicSource?: "parent" | "newer" | "unknown";
  rerun?: boolean;
  /** Between the two passes of a rerun, the signature goes missing (a run stopped between the two writes). */
  dropSigBetween?: boolean;
  /** Another finalize publishes 1.2.9 (with its signature) after this one's read, before its first write. */
  race?: boolean;
  /** This run's first write of latest.json lands, but R2's answer is lost: the CLI sees it fail. */
  lostReply?: boolean;
  /** The host's aws-cli version (default 2.22.35), and whether the job runs on codecast's host. */
  awsVersion?: string;
  codecastHost?: boolean;
  /** The CDN serves a newer release once this one is written (published since). */
  cdnNewer?: boolean;
  /** The CDN serves a signature no pinned key made. */
  cdnBadSig?: boolean;
};

async function runPublicRelease(options: PublicRelease = {}) {
  const root = mkdtempSync(join(tmpdir(), "cli-publication-"));
  // The checkout the steps run in: main holds the public release's commit P, then the source S, then a newer N.
  const work = join(root, "work");
  const origin = join(root, "origin.git");
  mkdirSync(work);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", work, ...a], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("init", "-q", "-b", "main");
  const commit = (m: string) => { git("commit", "-q", "--allow-empty", "-m", m); return git("rev-parse", "HEAD"); };
  const parent = commit("P");
  const source = commit("S");
  const newer = commit("N");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  symlinkSync(join(import.meta.dir, "../../platform"), join(work, "platform"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pinned = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
  mkdirSync(join(work, "packages/cli/src"), { recursive: true });
  writeFileSync(join(work, "packages/cli/src/releaseTrust.ts"), `export const TRUST = { keys: { "test-key": "${pinned}" } };\n`);

  const prefix = `cli/releases/v1.2.4/${source}`;
  const local = join(root, "cli-release");
  const bin = join(root, "bin");
  // The bucket, one file per key ("/" spelled "__"); the CDN below serves its latest.json and signature.
  const r2 = join(root, "r2");
  mkdirSync(local);
  mkdirSync(bin);
  mkdirSync(r2);
  mkdirSync(join(root, "cli-public"));
  const artifacts = Object.fromEntries(getRequiredReleaseAssetNames().map((name) => {
    const bytes = `verified ${name}`;
    writeFileSync(join(local, name), bytes);
    return [name, { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }];
  }));
  const expected = JSON.stringify({ version: "1.2.4", source_commit: source, artifacts });
  writeFileSync(join(root, "release-expected.json"), expected);
  writeFileSync(join(local, "release.json"), expected);
  writeFileSync(join(root, "cli-release-prefix"), prefix);
  const publicSource = { parent, newer, unknown: "e".repeat(40) }[options.publicSource ?? "parent"];
  writeFileSync(join(r2, "latest.json"), JSON.stringify({ version: options.publicVersion ?? "1.2.3", sourceCommit: publicSource }));
  writeFileSync(join(r2, "latest.json.sig"), "previous signature");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${join(root, "gh.log")}"\n`, { mode: 0o755 });
  // macOS has no flock; Linux runs the real one.
  if (!Bun.which("flock")) writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // R2 as the steps use it: s3 cp/rm, and s3api get/head/put (If-Match, If-None-Match on an ETag) and copy-object.
  writeFileSync(join(bin, "aws"), `#!/bin/bash
set -euo pipefail
file() { echo "$R2_DIR/\${1//\\//__}"; }
etag() { cksum "$1" | cut -d' ' -f1; }
# Another finalize publishing 1.2.9 and its signature, once, at the first write this one makes after its read.
race() {
  [[ -n "$RACE" && ! -e "$R2_DIR/.raced" ]] || return 0
  touch "$R2_DIR/.raced"
  printf '{"version":"1.2.9","sourceCommit":"%s"}' "$RACE" > "$(file latest.json)"
  echo "racer signature" > "$(file latest.json.sig)"
}
if [[ "$1" == "--version" ]]; then echo "aws-cli/$AWS_VERSION Python/3.12.6 Linux/6.1 exe/x86_64"; exit 0; fi
if [[ "$1" == "s3api" ]]; then
  sub=$2; shift 2
  key=""; body=""; im=""; inm=""; out=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --key) key=$2; shift 2 ;;
      --body) body=$2; shift 2 ;;
      --if-match) im=$2; shift 2 ;;
      --if-none-match) inm=$2; shift 2 ;;
      --*) shift 2 ;;
      *) out=$1; shift ;;
    esac
  done
  f=$(file "$key")
  case "$sub" in
    get-object) [[ -f "$f" ]] || exit 254; cp "$f" "$out"; etag "$f" ;;
    head-object) [[ -f "$f" ]] || exit 254 ;;
    put-object)
      [[ "$key" == latest.json ]] && race
      if [[ -n "$im" ]] && { [[ ! -f "$f" ]] || [[ "$(etag "$f")" != "$im" ]]; }; then echo "PreconditionFailed" >&2; exit 254; fi
      if [[ -n "$inm" && -f "$f" ]]; then echo "PreconditionFailed" >&2; exit 254; fi
      cp "$body" "$f"
      if [[ "$key" == latest.json && -n "$LOST_REPLY" && ! -e "$R2_DIR/.lost" ]]; then touch "$R2_DIR/.lost"; echo "Read timeout on endpoint URL" >&2; exit 255; fi ;;
    copy-object) echo "$key" >> "$R2_DIR/aliases"; [[ "$ALIAS_COPY_FAIL" == "0" || "$key" != codecast-darwin-arm64 ]] ;;
    *) exit 2 ;;
  esac
elif [[ "$1 $2" == "s3 cp" ]]; then
  if [[ "$3" == s3://* ]]; then src=$(file "\${3#s3://fixture/}"); [[ -f "$src" ]] || exit 1; cp "$src" "$4"; else cp "$3" "$(file "\${4#s3://fixture/}")"; fi
elif [[ "$1 $2" == "s3 rm" ]]; then
  [[ "$3" == */latest.json.sig ]] && race
  rm -rf "$(file "\${3#s3://fixture/}")"
else
  exit 2
fi
`, { mode: 0o755 });
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      if (pathname === "/latest.json") {
        if (options.cdnNewer && existsSync(join(r2, ".published"))) return new Response(JSON.stringify({ version: "1.2.7", sourceCommit: newer }));
        return new Response(Bun.file(join(r2, "latest.json")));
      }
      if (pathname === "/latest.json.sig") {
        if (options.cdnBadSig) return new Response(JSON.stringify({ signatures: [] }));
        return existsSync(join(r2, "latest.json.sig")) ? new Response(Bun.file(join(r2, "latest.json.sig"))) : new Response("missing", { status: 404 });
      }
      if (pathname.startsWith(`/${prefix}/`)) {
        const name = pathname.slice(prefix.length + 2);
        if (options.cutOffOnce && name === "codecast-linux-x64" && requests.filter((r) => r === pathname).length === 1) return new Response("veri");
        if (options.corruptImmutable && name === "codecast-windows-x64.exe") {
          return new Response("corrupted immutable bytes");
        }
        return new Response(Bun.file(join(local, name)));
      }
      return new Response("stale legacy alias bytes");
    },
  });
  const selected = steps.filter((s) => [
    "Verify immutable public release bytes",
    "Sign latest.json",
    LATEST_JSON,
    "Verify the exact public manifest and referenced bytes",
  ].includes(s.name) || s.name?.includes("legacy stable aliases"));
  const results: { name: string; code: number; stdout: string; stderr: string }[] = [];
  const githubEnv = join(root, "github-env");
  let failed = false;
  let firstSignature: string | null = null;
  try {
    // A rerun runs every step again in the same world, once the first pass has published.
    for (const pass of options.rerun ? [1, 2] : [1]) {
      if (pass === 2) {
        firstSignature = readFileSync(join(r2, "latest.json.sig"), "utf8");
        rmSync(githubEnv, { force: true });
        if (options.dropSigBetween) rmSync(join(r2, "latest.json.sig"));
      }
      for (const s of selected) {
        if (s.name === "Verify the exact public manifest and referenced bytes") writeFileSync(join(r2, ".published"), "");
        const run = s.run
          .replaceAll("https://dl.codecast.sh", `http://127.0.0.1:${server.port}`);
        // What earlier steps wrote to GITHUB_ENV, as the runner hands it on.
        const carried = existsSync(githubEnv)
          ? Object.fromEntries(readFileSync(githubEnv, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]))
          : {};
        const child = Bun.spawn(["bash", "-c", run], {
          cwd: work,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: root,
            RELEASE_VERSION: "1.2.4",
            SOURCE_COMMIT: source,
            R2_BUCKET: "fixture",
            R2_ENDPOINT: "http://unused.invalid",
            GITHUB_STEP_SUMMARY: join(root, "summary"),
            GITHUB_ENV: githubEnv,
            LATEST_JSON_LOCK: join(root, "latest.lock"),
            RELEASE_MANIFEST_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
            RELEASE_MANIFEST_KEY_ID: "test-key",
            R2_DIR: r2,
            RACE: options.race ? newer : "",
            LOST_REPLY: options.lostReply ? "1" : "",
            AWS_VERSION: options.awsVersion ?? "2.22.35",
            CLI_RELEASE_RUNNER: options.codecastHost ? "codecast" : "",
            ALIAS_COPY_FAIL: options.failAliasCopy ? "1" : "0",
            ...carried,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        results.push({ name: s.name, code, stdout, stderr });
        if (code !== 0 && !s["continue-on-error"]) {
          failed = true;
          break;
        }
      }
    }
    const sig = join(r2, "latest.json.sig");
    const gh = join(root, "gh.log");
    return {
      failed, results, requests, source,
      aliases: existsSync(join(r2, "aliases")) ? readFileSync(join(r2, "aliases"), "utf8").trim().split("\n") : [],
      manifest: JSON.parse(readFileSync(join(r2, "latest.json"), "utf8")),
      signature: existsSync(sig) ? readFileSync(sig, "utf8") : null,
      firstSignature,
      publicFiles: Object.fromEntries(readdirSync(join(root, "cli-public")).map((f) => [f, readFileSync(join(root, "cli-public", f), "utf8")])),
      gh: existsSync(gh) ? readFileSync(gh, "utf8") : "",
      out: (name: string) => results.filter((r) => r.name === name).map((r) => r.stdout + r.stderr).join("\n"),
    };
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the build it made (ct-102056)", () => {
  test("CLI commits landing on main after the build commit never refuse the release", () => {
    for (const { name, run } of runs) {
      expect(run, name).not.toMatch(/git diff --name-only "\$SOURCE_COMMIT"\.\.HEAD/);
      expect(run, name).not.toContain("head-cli-package.json");
    }
    expect(step("Tag the source commit").run).toContain('git merge-base --is-ancestor "$SOURCE_COMMIT" origin/main');
  });

  test("the tag is an annotated vX on the source commit itself, and nothing is committed to main", () => {
    const run = step("Tag the source commit").run;
    expect(run).toContain('git tag -a "$tag" "$SOURCE_COMMIT"');
    expect(run).toContain('git push origin "refs/tags/$tag"');
    expect(run).toContain('"$tagged" != "$SOURCE_COMMIT"');
    for (const r of runs) {
      expect(r.run, r.name).not.toContain("git commit");
      expect(r.run, r.name).not.toContain("HEAD:main");
    }
  });

  test("a new draft is read back until GitHub serves it by its tag", () => {
    const create = step("Create or verify GitHub release").run;
    const made = create.indexOf("created_draft=true");
    const wait = create.indexOf('read_release && break');
    expect(made).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(made);
  });

  test("a version already public from another source commit is refused", () => {
    expect(step("Validate immutable release identity and source").run).toContain('"$public_version" == "$RELEASE_VERSION" && "$public_source" != "$SOURCE_COMMIT"');
  });
});

describe("the darwin pair from the builder, the rest built here", () => {
  const helper = "c".repeat(64);
  const darwin = { sha256: "a".repeat(64), size: 2_000_000, computer_helper_sha256: helper };
  /** The validate step's manifest checks, from the darwin loop to the filter, on a manifest of `artifacts`. */
  function validate(artifacts: Record<string, unknown>) {
    const run = step("Validate immutable release identity and source").run as string;
    // A run's text has its block indent stripped: the artifacts list, then the darwin checks through the filter.
    const filtered = "mv $RUNNER_TEMP/release-expected.darwin.json $RUNNER_TEMP/release-expected.json";
    const body = run.slice(run.indexOf("artifacts=("), run.indexOf(")\n", run.indexOf("artifacts=(")) + 2)
      + run.slice(run.indexOf("for artifact in codecast-darwin-arm64 codecast-darwin-x64; do"), run.indexOf(filtered) + filtered.length);
    const root = mkdtempSync(join(tmpdir(), "cli-validate-"));
    try {
      writeFileSync(join(root, "release-expected.json"), JSON.stringify({ version: "1.2.4", imsg: { sha256: "d".repeat(64) }, artifacts }));
      const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${body}`], { env: { ...process.env, RUNNER_TEMP: root } });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), manifest: r.exitCode === 0 ? JSON.parse(readFileSync(join(root, "release-expected.json"), "utf8")) : null };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("a builder's darwin pair passes and is kept, with the manifest's other fields", () => {
    const r = validate({ "codecast-darwin-arm64": darwin, "codecast-darwin-x64": darwin });
    expect(r.code).toBe(0);
    expect(Object.keys(r.manifest.artifacts).sort()).toEqual(["codecast-darwin-arm64", "codecast-darwin-x64"]);
    expect(r.manifest.imsg).toEqual({ sha256: "d".repeat(64) });
  });

  test("a builder that still lists all five has its linux and windows entries dropped", () => {
    const other = { sha256: "b".repeat(64), size: 2_000_000 };
    const r = validate({ "codecast-darwin-arm64": darwin, "codecast-darwin-x64": darwin, "codecast-linux-arm64": other, "codecast-linux-x64": other, "codecast-windows-x64.exe": other });
    expect(r.code).toBe(0);
    expect(Object.keys(r.manifest.artifacts).sort()).toEqual(["codecast-darwin-arm64", "codecast-darwin-x64"]);
  });

  test("a missing darwin entry, a darwin entry without its helper, or an unknown filename is refused", () => {
    expect(validate({ "codecast-darwin-arm64": darwin }).code).not.toBe(0);
    expect(validate({ "codecast-darwin-arm64": darwin, "codecast-darwin-x64": { ...darwin, computer_helper_sha256: undefined } }).code).not.toBe(0);
    const unknown = validate({ "codecast-darwin-arm64": darwin, "codecast-darwin-x64": darwin, "codecast-freebsd-x64": darwin });
    expect(unknown.code).not.toBe(0);
    expect(unknown.out).toContain("artifact manifest contains an unexpected filename");
  });

  /** The build step up to its manifest, with a git, a bun and a jq that write down what they were given. */
  function build(bunInstall: string) {
    const run = step("Build the non-macOS binaries").run as string;
    const root = mkdtempSync(join(tmpdir(), "cli-build-packages-"));
    const bin = join(root, "bin");
    const shared = join(root, "machine-cache");
    try {
      for (const d of [bin, shared]) mkdirSync(d);
      writeFileSync(join(shared, "kept"), "kept");
      const fake = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
      fake("git", `case "$2" in add) mkdir -p "$4/packages/cli/scripts"; echo : > "$4/packages/cli/scripts/guard-no-src-shadow.sh"; echo '{}' > "$4/packages/cli/package.json"; echo 'const finalizeTargets = 1' > "$4/packages/cli/scripts/build-with-native.ts" ;; remove) rm -rf "$4" ;; esac`);
      fake("bun", `echo "$1 $BUN_INSTALL_CACHE_DIR" >> "${join(root, "bun.log")}"\n[[ "$1" == install ]] || exit 0\n${bunInstall}`);
      fake("timeout", 'while [[ "$1" == --* ]]; do shift; done\necho "limit $1"; shift; exec "$@"');
      writeFileSync(join(root, "release-expected.json"), "{}");
      const r = Bun.spawnSync(["bash", "-c", run.slice(0, run.lastIndexOf("for artifact in \\"))], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_WORKSPACE: root, SOURCE_COMMIT: "abc", RELEASE_VERSION: "1.2.4", BUN_INSTALL_CACHE_DIR: shared },
      });
      return { code: r.exitCode, out: r.stdout.toString(), root, calls: readFileSync(join(root, "bun.log"), "utf8").trim().split("\n"), left: readdirSync(root), shared: readdirSync(shared) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("the build installs into a folder of its own, uses only that one, and takes it away", () => {
    const r = build('mkdir -p "$BUN_INSTALL_CACHE_DIR"; echo x > "$BUN_INSTALL_CACHE_DIR/a-package"');
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.split(" ")[0])).toEqual(["install", "scripts/build-with-native.ts", `${r.root}/packages/cli/scripts/verify-no-autoload.ts`]);
    expect(new Set(r.calls.map((c) => c.split(" ")[1]))).toEqual(new Set([join(r.root, "cli-build-packages")]));
    expect(r.out).toContain("limit 600");
    expect(r.left).not.toContain("cli-build-packages");
    expect(r.left).not.toContain("cli-build");
    expect(r.shared).toEqual(["kept"]);
  });

  test("an install that fails or runs out of time stops the release, with nothing built", () => {
    const r = build("exit 124");
    expect(r.code).toBe(124);
    expect(r.calls).toHaveLength(1);
  });

  test("the build step adds each linux and windows binary it built to the manifest", () => {
    const run = step("Build the non-macOS binaries").run as string;
    const merge = run.slice(run.lastIndexOf("for artifact in \\"));
    const root = mkdtempSync(join(tmpdir(), "cli-build-merge-"));
    const bin = join(root, "bin");
    try {
      mkdirSync(join(root, "out"));
      mkdirSync(bin);
      // GNU stat's -c, as the Linux runner has it.
      writeFileSync(join(bin, "stat"), `#!/bin/sh\nwc -c < "$3" | tr -d ' '\n`, { mode: 0o755 });
      for (const name of ["codecast-linux-arm64", "codecast-linux-x64", "codecast-windows-x64.exe"]) writeFileSync(join(root, "out", name), `built ${name}`);
      writeFileSync(join(root, "release-expected.json"), JSON.stringify({ version: "1.2.4", artifacts: { "codecast-darwin-arm64": darwin, "codecast-darwin-x64": darwin } }));
      const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail\noutput_root=${join(root, "out")}\n${merge}`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root } });
      expect(r.exitCode).toBe(0);
      const artifacts = JSON.parse(readFileSync(join(root, "release-expected.json"), "utf8")).artifacts;
      expect(Object.keys(artifacts).sort()).toEqual(getRequiredReleaseAssetNames().slice().sort());
      const bytes = "built codecast-windows-x64.exe";
      expect(artifacts["codecast-windows-x64.exe"]).toEqual({ sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
      expect(artifacts["codecast-darwin-arm64"]).toEqual(darwin);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("downloading the builder artifacts", () => {
  // R2 holds this version's staging objects under cli/staging/v<version>/ and an older release's bytes at the root
  // aliases. The poll recorded the staging objects; the re-check after the download must read those same keys.
  test("the snapshot re-check reads the staging objects the poll recorded, not the root aliases", async () => {
    const root = mkdtempSync(join(tmpdir(), "cli-download-"));
    try {
      const r2 = join(root, "r2");
      const bin = join(root, "bin");
      mkdirSync(r2);
      mkdirSync(bin);
      const put = (key: string, bytes: string) => writeFileSync(join(r2, key.replaceAll("/", "__")), bytes, { mode: 0o755 });
      const artifacts: Record<string, { sha256: string; size: number }> = {};
      const snapshot: string[] = [];
      // The darwin pair comes from staging; the other three are this job's own build.
      mkdirSync(join(root, "cli-build-output"));
      for (const name of getRequiredReleaseAssetNames()) {
        const bytes = name === "codecast-linux-x64" ? "#!/bin/sh\necho 1.2.4\n" : `new ${name}`;
        put(name, `an older release's ${name}, a different length`);
        artifacts[name] = { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
        if (name.startsWith("codecast-darwin-")) {
          // The cut stages the darwin pair zstd-compressed; the download unpacks them and checks the manifest's hash.
          const packed = Bun.zstdCompressSync(Buffer.from(bytes), { level: 9 });
          writeFileSync(join(r2, `cli/staging/v1.2.4/${name}.zst`.replaceAll("/", "__")), packed);
          snapshot.push([`${name}.zst`, "staging", `"${createHash("md5").update(packed).digest("hex")}"`, "2026-12-19T00:00:00Z", packed.length].join("\t"));
        } else {
          writeFileSync(join(root, "cli-build-output", name), bytes, { mode: 0o755 });
        }
      }
      writeFileSync(join(root, "release-expected.json"), JSON.stringify({ version: "1.2.4", artifacts }));
      writeFileSync(join(root, "cli-object-snapshot.tsv"), snapshot.join("\n") + "\n");
      writeFileSync(join(bin, "aws"), `#!/bin/bash
set -euo pipefail
file() { echo "${r2}/\${1//\\//__}"; }
if [[ "$1 $2" == "s3 cp" ]]; then cp "$(file "\${3#s3://fixture/}")" "$4"; exit 0; fi
if [[ "$1 $2" == "s3api head-object" ]]; then
  while [[ $# -gt 0 && "$1" != "--key" ]]; do shift; done
  f=$(file "$2"); [[ -f "$f" ]] || exit 254
  printf '{"ETag":"\\\\"%s\\\\"","LastModified":"2026-12-19T00:00:00Z","ContentLength":%s}' "$(md5 -q "$f" 2>/dev/null || md5sum "$f" | cut -d' ' -f1)" "$(wc -c < "$f" | tr -d ' ')"
  exit 0
fi
exit 2
`, { mode: 0o755 });
      // GNU stat's -c, and file's descriptor for each kind of binary, as the Linux runner has them.
      writeFileSync(join(bin, "stat"), `#!/bin/sh\nwc -c < "$3" | tr -d ' '\n`, { mode: 0o755 });
      writeFileSync(join(bin, "file"), `#!/bin/sh
case "$2" in
  *darwin-arm64) echo "Mach-O 64-bit executable arm64" ;;
  *darwin-x64) echo "Mach-O 64-bit executable x86_64" ;;
  *linux-arm64) echo "ELF 64-bit LSB executable, ARM aarch64" ;;
  *linux-x64) echo "ELF 64-bit LSB executable, x86-64" ;;
  *) echo "PE32+ executable (console) x86-64" ;;
esac
`, { mode: 0o755 });
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_WORKSPACE: join(import.meta.dir, "../.."), RELEASE_VERSION: "1.2.4", R2_BUCKET: "fixture", R2_ENDPOINT: "http://unused.invalid" };
      const child = Bun.spawn(["bash", "-c", step("Download and validate the builder artifacts").run], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(out + err).not.toContain("changed while the release snapshot was downloading");
      expect(code).toBe(0);
      expect(readFileSync(join(root, "cli-release/codecast-windows-x64.exe"), "utf8")).toBe("new codecast-windows-x64.exe");
      expect(readFileSync(join(root, "cli-release/codecast-darwin-arm64"), "utf8")).toBe("new codecast-darwin-arm64");
      expect(existsSync(join(root, "cli-release/codecast-darwin-arm64.zst"))).toBe(false);
      // Moved out of the build's folder: run again over what is left, the step stops rather than publish a part of the set.
      expect(existsSync(join(root, "cli-build-output/codecast-linux-x64"))).toBe(false);
      const again = Bun.spawnSync(["bash", "-c", step("Download and validate the builder artifacts").run], { env });
      expect(again.exitCode).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("public release publication", () => {
  test("publishes verified immutable bytes when legacy URLs stay stale", async () => {
    const result = await runPublicRelease();
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.manifest.version).toBe("1.2.4");
    expect(result.manifest.sourceCommit).toBe(result.source);
    for (const binary of Object.values(result.manifest.binaries) as { url: string; sha256: string }[]) {
      expect(binary.url).toContain(`/cli/releases/v1.2.4/${result.source}/`);
      expect(binary.sha256).toHaveLength(64);
    }
    expect(result.requests.every((url) => url === "/latest.json" || url === "/latest.json.sig" || url.startsWith("/cli/releases/"))).toBe(true);
    // GitHub's "Latest" moves to it only once latest.json names it, with a signature a pinned key verifies.
    expect(result.gh).toContain("release edit v1.2.4 --latest");
  }, 30_000);

  test("keeps the predecessor manifest when immutable bytes do not match", async () => {
    const result = await runPublicRelease({ corruptImmutable: true });
    expect(result.failed).toBe(true);
    expect(result.manifest.version).toBe("1.2.3");
    expect(result.results.at(-1)?.stdout).toContain("immutable public checksum did not converge");
  }, 30_000);

  test("a download cut off part way is taken again from its start, and no binary is saved", async () => {
    const result = await runPublicRelease({ cutOffOnce: true });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.requests.filter((r) => r.endsWith("/codecast-linux-x64"))).toHaveLength(2);
    const sums = Object.fromEntries((Object.values(result.manifest.binaries) as { url: string; sha256: string }[]).map((b) => [`${b.url.split("/").at(-1)}.sha256`, `${b.sha256}\n`]));
    expect(result.publicFiles).toMatchObject(sums);
    expect(Object.keys(result.publicFiles).filter((f) => f.startsWith("codecast-") && !f.endsWith(".sha256"))).toEqual([]);
  }, 30_000);

  test("publishes over any older public version, gaps included, with the signature over its exact bytes", async () => {
    const result = await runPublicRelease({ publicVersion: "1.1.990" });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.manifest.version).toBe("1.2.4");
    expect(result.signature).toContain("test-key");
  }, 30_000);

  test("superseded: over a newer public version it publishes nothing to latest.json and passes", async () => {
    const result = await runPublicRelease({ publicVersion: "1.2.5" });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.manifest.version).toBe("1.2.5");
    expect(result.signature).toBe("previous signature");
    expect(result.results.find((r) => r.name === LATEST_JSON)?.stdout).toContain("superseded: latest.json already names 1.2.5, newer than 1.2.4");
    expect(result.results.find((r) => r.name === "Verify the exact public manifest and referenced bytes")?.stdout).toContain("superseded");
    expect(result.gh).not.toContain("--latest");
  }, 30_000);

  test("superseded by ancestry: a higher version whose source lacks the public release's commit publishes nothing", async () => {
    for (const publicSource of ["newer", "unknown"] as const) {
      const result = await runPublicRelease({ publicVersion: "1.2.3", publicSource });
      expect(result.failed, JSON.stringify(result.results)).toBe(false);
      expect(result.manifest.version).toBe("1.2.3");
      expect(result.signature).toBe("previous signature");
      expect(result.out(LATEST_JSON)).toContain(`does not hold`);
    }
  }, 60_000);

  test("another finalize that publishes between the read and the write wins: the step reads again and stands down", async () => {
    const result = await runPublicRelease({ race: true });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.manifest.version).toBe("1.2.9");
    expect(result.signature).toBe("racer signature\n");
    expect(result.out(LATEST_JSON)).toContain("latest.json changed under attempt 1");
    expect(result.out(LATEST_JSON)).toContain("latest.json already names 1.2.9, newer than 1.2.4");
  }, 30_000);

  test("a rerun after a run stopped between the two writes puts the signature back, and verify checks it", async () => {
    const result = await runPublicRelease({ rerun: true, dropSigBetween: true });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.signature).toBe(result.firstSignature);
    expect(result.out(LATEST_JSON)).toContain("was public without its own signature; it is written");
  }, 30_000);

  test("a write that lands with its answer lost: the next read finds its own bytes and signs them", async () => {
    const result = await runPublicRelease({ lostReply: true });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.manifest).toMatchObject({ version: "1.2.4", sourceCommit: result.source });
    expect(result.signature).not.toBe("previous signature");
    expect(result.out(LATEST_JSON)).toContain("latest.json changed under attempt 1, or its write went unanswered");
    expect(result.out(LATEST_JSON)).toContain("was public without its own signature; it is written");
    // Verify passed, so the signature is over these bytes with a pinned key.
    expect(result.results.find((r) => r.name === "Verify the exact public manifest and referenced bytes")?.code).toBe(0);
  }, 30_000);

  test("an older aws on codecast's host stops the step before any write; elsewhere it warns and goes on under the lock", async () => {
    const closed = await runPublicRelease({ awsVersion: "2.15.0", codecastHost: true });
    expect(closed.failed).toBe(true);
    expect(closed.out(LATEST_JSON)).toContain("If-Match needs aws-cli 2.22 or newer");
    expect(closed.manifest.version).toBe("1.2.3");
    const open = await runPublicRelease({ awsVersion: "2.15.0" });
    expect(open.failed, JSON.stringify(open.results)).toBe(false);
    expect(open.out(LATEST_JSON)).toContain("has no --if-match");
    expect(open.manifest.version).toBe("1.2.4");
  }, 60_000);

  test("verify fails a public manifest no pinned key signed", async () => {
    const result = await runPublicRelease({ cdnBadSig: true });
    expect(result.failed).toBe(true);
    expect(result.results.at(-1)?.stdout).toContain("with a signature a pinned key verifies");
    expect(result.gh).not.toContain("--latest");
  }, 60_000);

  test("verify stands down when a newer release published after this one, and the aliases stay on it", async () => {
    const result = await runPublicRelease({ cdnNewer: true });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.out("Verify the exact public manifest and referenced bytes")).toContain("superseded: latest.json names 1.2.7, published after 1.2.4");
    expect(result.gh).not.toContain("--latest");
  }, 30_000);

  test("a rerun over its own public release writes nothing and verifies; the same version from another commit is refused", async () => {
    const rerun = await runPublicRelease({ rerun: true });
    expect(rerun.failed, JSON.stringify(rerun.results)).toBe(false);
    expect(rerun.manifest.version).toBe("1.2.4");
    expect(rerun.signature).toBe(rerun.firstSignature);
    expect(rerun.results.find((r, i) => i > 3 && r.name === LATEST_JSON)?.stdout).toContain("1.2.4 is already public");
    const other = await runPublicRelease({ publicVersion: "1.2.4" });
    expect(other.failed).toBe(true);
    expect(other.results.at(-1)?.stdout).toContain("already public from");
  }, 30_000);

  test("a legacy alias copy failure cannot undo a verified publication", async () => {
    const result = await runPublicRelease({ failAliasCopy: true });
    expect(result.failed, JSON.stringify(result.results)).toBe(false);
    expect(result.manifest.version).toBe("1.2.4");
    const alias = steps.find((s) => s.name?.includes("legacy stable aliases"));
    expect(alias["continue-on-error"]).toBe(true);
    expect(alias["timeout-minutes"]).toBeLessThanOrEqual(3);
    expect(at(alias.name)).toBeGreaterThan(at("Verify the exact public manifest and referenced bytes"));
    expect(result.results.at(-1)?.code).not.toBe(0);
    expect(result.aliases.sort()).toEqual(getRequiredReleaseAssetNames().slice().sort());
  }, 30_000);
});

describe("the CI gate on the source commit", () => {
  /**
   * The gate step against a fake `gh` that answers from fixtures and a real clone whose main holds the source commit S
   * and a later commit D on top of it. `runs` are main's push runs, newest first, by commit: "S" or "D". `statuses` are
   * the commit statuses GitHub holds on each, newest first; `pushedMinutesAgo` is the age of the runs.
   */
  async function gate(
    runs: Array<{ id: number; on: "S" | "D"; status: string; conclusion: string | null; verify?: [string, string | null] }>,
    opts: { flaky?: boolean; statuses?: Partial<Record<"S" | "D" | "E", object[]>>; pushedMinutesAgo?: number; later?: boolean } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "finalize-ci-gate-"));
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).stdout.toString().trim();
    try {
      const origin = join(root, "origin.git");
      const work = join(root, "work");
      mkdirSync(origin);
      git(origin, "init", "-q", "--bare", "-b", "main");
      git(root, "clone", "-q", origin, work);
      const commit = (msg: string) => { git(work, "commit", "-q", "--allow-empty", "-m", msg); return git(work, "rev-parse", "HEAD"); };
      commit("base");
      const S = commit("source");
      const D = commit("later");
      const E = opts.later ? commit("latest, no CI job") : "";
      git(work, "push", "-q", "origin", "HEAD:main");
      const sha = { S, D };
      const fixtures = join(root, "fixtures");
      mkdirSync(fixtures);
      const run = (r: (typeof runs)[number], i: number) => ({ id: r.id, head_sha: sha[r.on], status: r.status, conclusion: r.conclusion, created_at: new Date(Date.now() - (opts.pushedMinutesAgo ?? 1) * 60_000 - i * 1000).toISOString().replace(/\.\d+Z$/, "Z") });
      writeFileSync(join(fixtures, "main.json"), JSON.stringify({ workflow_runs: runs.map(run) }));
      writeFileSync(join(fixtures, "own.json"), JSON.stringify({ workflow_runs: runs.map(run).filter((r) => r.head_sha === S) }));
      for (const r of runs) writeFileSync(join(fixtures, `jobs-${r.id}.json`), JSON.stringify({ jobs: r.verify ? [{ name: "test-cli", status: "completed", conclusion: "success" }, { name: "verify", status: r.verify[0], conclusion: r.verify[1] }] : [] }));
      for (const on of ["S", "D", "E"] as const) writeFileSync(join(fixtures, `statuses-${{ ...sha, E }[on]}.json`), JSON.stringify(opts.statuses?.[on] ?? []));
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "gh"), `#!/bin/bash
path="$2"; filter="$4"
case "$path" in
  *"/commits/"*"/statuses?"*) id=\${path#*/commits/}; f=statuses-\${id%%/*}.json ;;
  *"/actions/workflows/ci.yml/runs?head_sha="*) f=own.json ;;
  *"/actions/workflows/ci.yml/runs?branch=main"*) f=main.json ;;
  *"/actions/runs/"*"/jobs"*) id=\${path#*/actions/runs/}; f=jobs-\${id%%/*}.json ;;
  *) exit 2 ;;
esac
# flaky: the first read of each endpoint answers a 502, as GitHub's API sometimes does; gh prints the error body on stdout.
if [[ -n "\${FLAKY:-}" && ! -e "$FIXTURES/$f.failed" ]]; then touch "$FIXTURES/$f.failed"; printf '{"message":"Server Error"}'; echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
jq -r "$filter" "$FIXTURES/$f"
`, { mode: 0o755 });
      // Three passes, no waiting between them.
      const script = (step("Wait for CI on the source commit").run as string).replace("seq 1 360", "seq 1 3").replaceAll("sleep 15", "sleep 0");
      const child = Bun.spawn(["bash", "-c", script], { cwd: work, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURES: fixtures, SOURCE_COMMIT: S, GITHUB_REPOSITORY: "acme/app", GH_TOKEN: "x", GH_RETRY_SECONDS: "0", FLAKY: opts.flaky ? "1" : "" }, stdout: "pipe", stderr: "pipe" });
      const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { code, out: stdout.replaceAll(S, "S").replaceAll(D, "D") };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("the source commit's own verify decides while its run stands", async () => {
    expect(await gate([{ id: 2, on: "D", status: "completed", conclusion: "failure", verify: ["completed", "failure"] }, { id: 1, on: "S", status: "completed", conclusion: "success", verify: ["completed", "success"] }]))
      .toMatchObject({ code: 0, out: expect.stringContaining("CI verify is green on S (run 1)") });
    expect(await gate([{ id: 1, on: "S", status: "completed", conclusion: "failure", verify: ["completed", "failure"] }]))
      .toMatchObject({ code: 1, out: expect.stringContaining("CI verify ended failure on S (run 1)") });
    // Still running: no later run decides for it, and the gate keeps waiting.
    expect(await gate([{ id: 2, on: "D", status: "completed", conclusion: "success", verify: ["completed", "success"] }, { id: 1, on: "S", status: "in_progress", conclusion: null, verify: ["in_progress", null] }]))
      .toMatchObject({ code: 1, out: expect.stringContaining("reached no verdict") });
  }, 30_000);

  const status = (state: string, over: object = {}) => ({ context: "codecast/codecast-ci", state, description: `codecast-ci ${state}`, creator: { login: "codecast-sh[bot]" }, ...over });
  const githubRed = { id: 1, on: "S", status: "completed", conclusion: "failure", verify: ["completed", "failure"] } as const;
  const githubGreen = { id: 1, on: "S", status: "completed", conclusion: "success", verify: ["completed", "success"] } as const;
  const as = (r: typeof githubRed | typeof githubGreen) => [{ ...r, verify: [...r.verify] as [string, string] }];

  test("codecast CI's verdict on the source commit settles it, whatever GitHub's own run says or has yet to say", async () => {
    // dp-7882: codecast CI passed the commit, and a flaky test failed GitHub's run of it.
    expect(await gate(as(githubRed), { statuses: { S: [status("success"), status("pending")] } })).toMatchObject({ code: 0, out: expect.stringContaining("codecast CI is green on S") });
    expect(await gate([{ id: 1, on: "S", status: "in_progress", conclusion: null }], { statuses: { S: [status("success")] } })).toMatchObject({ code: 0 });
    expect(await gate(as(githubGreen), { statuses: { S: [status("failure")] } })).toMatchObject({ code: 1, out: expect.stringContaining("codecast CI ended failure on S") });
    // Pending: GitHub's verdict is not taken until 10 minutes after the push, however long this step has waited.
    expect(await gate(as(githubRed), { statuses: { S: [status("pending")] }, pushedMinutesAgo: 9 })).toMatchObject({ code: 1, out: expect.stringContaining("reached no verdict") });
    expect(await gate(as(githubGreen), { statuses: { S: [status("pending")] }, pushedMinutesAgo: 11 })).toMatchObject({ code: 0, out: expect.stringContaining("CI verify is green on S") });
  }, 60_000);

  test("a later commit standing in for the source is judged by the same rule", async () => {
    const later = (state: string, verify: string, pushedMinutesAgo?: number) =>
      gate([{ id: 2, on: "D", status: "completed", conclusion: verify, verify: ["completed", verify] }, { id: 1, on: "S", status: "completed", conclusion: "cancelled" }], { statuses: { D: [status(state)] }, pushedMinutesAgo });
    expect(await later("success", "failure")).toMatchObject({ code: 0, out: expect.stringContaining("codecast CI is green on D, which holds S") });
    expect(await later("failure", "success")).toMatchObject({ code: 1, out: expect.stringContaining("codecast CI ended failure on D, the newest main commit holding S") });
    expect(await later("pending", "failure", 9)).toMatchObject({ code: 1, out: expect.stringContaining("reached no verdict") });
    expect(await later("pending", "success", 9)).toMatchObject({ code: 1, out: expect.stringContaining("reached no verdict") });
    expect(await later("pending", "success", 11)).toMatchObject({ code: 0, out: expect.stringContaining("CI verify is green on D, which holds S (run 2") });
  }, 60_000);

  test("only a verdict codecast's App posted on that commit's main run counts; without one GitHub's decides", async () => {
    for (const no of [status("success", { creator: { login: "someone" } }), status("success", { context: "codecast/codecast-ci-landing" }), status("success", { description: "not triggered: no CI job runs for this change" }), status("error")])
      expect(await gate(as(githubRed), { statuses: { S: [no] } }), JSON.stringify(no)).toMatchObject({ code: 1, out: expect.stringContaining("CI verify ended failure on S") });
    // The source's GitHub run was replaced: codecast's pass on a later commit holding it counts, as GitHub's would.
    expect(await gate([{ id: 2, on: "D", status: "in_progress", conclusion: null, verify: ["in_progress", null] }, { id: 1, on: "S", status: "completed", conclusion: "cancelled" }], { statuses: { D: [status("success")] } }))
      .toMatchObject({ code: 0, out: expect.stringContaining("codecast CI is green on D, which holds S") });
  }, 60_000);

  test("with no CI run on GitHub at all, codecast's statuses alone decide", async () => {
    expect(await gate([], { statuses: { S: [status("success")] } })).toMatchObject({ code: 0, out: expect.stringContaining("codecast CI is green on S") });
    expect(await gate([], { statuses: { S: [status("failure")] } })).toMatchObject({ code: 1, out: expect.stringContaining("codecast CI ended failure on S") });
    // Still going on the source: no later commit stands in for it.
    expect(await gate([], { statuses: { S: [status("pending")], D: [status("success")] } })).toMatchObject({ code: 1, out: expect.stringContaining("reached no verdict") });
    // Superseded on the source: the later commit whose run replaced it decides.
    expect(await gate([], { statuses: { S: [status("error")], D: [status("success")] } })).toMatchObject({ code: 0, out: expect.stringContaining("codecast CI is green on D, which holds S") });
    expect(await gate([], { statuses: { S: [status("error")], D: [status("failure")] } })).toMatchObject({ code: 1, out: expect.stringContaining("codecast CI ended failure on D") });
    expect(await gate([])).toMatchObject({ code: 1, out: expect.stringContaining("reached no verdict") });
    // A newer commit that ran no job hides neither a red nor a green under it.
    const untriggered = status("success", { description: "not triggered: no CI job runs for this change" });
    for (const [state, code] of [["failure", 1], ["success", 0]] as const)
      expect(await gate([], { later: true, statuses: { S: [status("error")], D: [status(state)], E: [untriggered] } })).toMatchObject({ code, out: expect.stringContaining(code ? "codecast CI ended failure on D" : "codecast CI is green on D") });
  }, 60_000);

  test("a 502 from GitHub's API is retried, not fatal", async () => {
    // Own run listing and its jobs each fail once.
    expect(await gate([{ id: 1, on: "S", status: "completed", conclusion: "success", verify: ["completed", "success"] }], { flaky: true }))
      .toMatchObject({ code: 0, out: expect.stringContaining("CI verify is green on S (run 1)") });
    // The main listing and the later run's jobs each fail once too.
    expect(await gate([{ id: 2, on: "D", status: "completed", conclusion: "success", verify: ["completed", "success"] }, { id: 1, on: "S", status: "completed", conclusion: "cancelled" }], { flaky: true }))
      .toMatchObject({ code: 0, out: expect.stringContaining("CI verify is green on D, which holds S (run 2") });
  }, 30_000);

  test("a source run replaced by a newer push, or finished with no jobs, takes a later main run's verdict", async () => {
    for (const own of [{ status: "completed", conclusion: "cancelled" }, { status: "completed", conclusion: "failure" }]) {
      const green = await gate([{ id: 2, on: "D", status: "completed", conclusion: "success", verify: ["completed", "success"] }, { id: 1, on: "S", ...own }]);
      expect(green).toMatchObject({ code: 0, out: expect.stringContaining("CI verify is green on D, which holds S (run 2") });
      const red = await gate([{ id: 2, on: "D", status: "completed", conclusion: "failure", verify: ["completed", "failure"] }, { id: 1, on: "S", ...own }]);
      expect(red).toMatchObject({ code: 1, out: expect.stringContaining("CI verify ended failure on D, the newest main commit holding S (run 2)") });
    }
    // The later run is still going: the gate waits for it.
    expect(await gate([{ id: 2, on: "D", status: "in_progress", conclusion: null, verify: ["in_progress", null] }, { id: 1, on: "S", status: "completed", conclusion: "cancelled" }]))
      .toMatchObject({ code: 1, out: expect.stringContaining("reached no verdict") });
  }, 60_000);
});

describe("the release on codecast's own machines (vars.CLI_RELEASE_RUNNER == 'codecast')", () => {
  const CODECAST_GATE = "Check codecast's CI verdict on the source commit";

  test("GitHub's verify gate is GitHub's alone, and codecast's verdict gates codecast's run", () => {
    expect(step("Wait for CI on the source commit").if).toBe("${{ vars.CLI_RELEASE_RUNNER != 'codecast' }}");
    expect(step(CODECAST_GATE).if).toBe("${{ vars.CLI_RELEASE_RUNNER == 'codecast' }}");
    expect(step(CODECAST_GATE).env.CI_VERDICT).toBe("${{ inputs.ci_verdict }}");
    expect(step(CODECAST_GATE).run).toContain("bun scripts/ci/release-ci-verdict.ts");
  });

  test("on codecast's host the job finds the account's own aws before any step calls it", () => {
    const own = step("Use the host's own tools");
    expect(own.if).toBe("${{ vars.CLI_RELEASE_RUNNER == 'codecast' }}");
    expect(own.run).toContain('echo "$home/.local/bin" >> "$GITHUB_PATH"');
    // Written last, so it comes first: the real gh ahead of cast's wrapper.
    expect(own.run.indexOf('echo "$home/.local/libexec/codecast" >> "$GITHUB_PATH"')).toBeGreaterThan(own.run.indexOf('echo "$home/.local/bin" >> "$GITHUB_PATH"'));
    expect(own.run).toContain("gh --version");
    const firstAws = runs.find((r) => r.name !== own.name && /\baws /.test(r.run))!;
    expect(at(own.name)).toBeLessThan(at(firstAws.name));
  });

  test("codecast's gate comes before the first public write, as GitHub's does", () => {
    expect(at(CODECAST_GATE)).toBeLessThan(at("Stage immutable release objects"));
    expect(at("Wait for CI on the source commit")).toBeLessThan(at("Stage immutable release objects"));
  });

  test("a dry run writes nothing: every step that stages, tags or publishes is skipped", () => {
    const writes = ["Wait for the two darwin staging objects", "Download and validate the builder artifacts", "Stage immutable release objects", "Verify immutable public release bytes", "Tag the source commit", "Create or verify GitHub release", "Verify the release is still a draft", "Verify every required release asset is present", PUBLISH, LATEST_JSON, "Sign latest.json", "Verify the exact public manifest and referenced bytes", "Refresh legacy stable aliases"];
    for (const name of writes) expect(step(name).if, name).toBe("${{ !inputs.dry_run }}");
    // The one step that asks for a token is skipped too, and it runs only for a release codecast itself sends.
    expect(step(NEW_TOKEN).if).toBe("${{ !inputs.dry_run && vars.CLI_RELEASE_RUNNER == 'codecast' && inputs.deploy != '' }}");
    // Every step after the validation is either one of those, the build, or a gate.
    const free = new Set(["Use the host's own tools", "Validate immutable release identity and source", "Build the non-macOS binaries", "Wait for CI on the source commit", CODECAST_GATE]);
    for (const s of steps.filter((x) => x.run && !free.has(x.name))) expect([...writes, NEW_TOKEN], s.name).toContain(s.name);
  });

  test("no step goes on after the token is refused, and nothing before the tag uses the new one", () => {
    const from = at(NEW_TOKEN);
    expect(names[from + 1]).toBe("Tag the source commit");
    expect(steps[from]["continue-on-error"]).toBeUndefined();
    for (const s of steps.slice(from)) expect(String(s.if ?? ""), s.name).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    for (const s of steps.slice(0, from)) expect(JSON.stringify(s), s.name).not.toContain("RELEASE_TOKEN");
  });

  test("the new GitHub token is asked for after the publication claim, and every later GitHub call uses it", () => {
    const claim = runs.find(({ run }) => run.includes("http://localhost/publish"))!;
    expect(at(claim.name)).toBeLessThan(at(NEW_TOKEN));
    const later = steps.slice(at(NEW_TOKEN)).flatMap((s) => s.env?.GH_TOKEN ? [{ name: s.name, token: String(s.env.GH_TOKEN) }] : []);
    expect(later.length).toBeGreaterThan(0);
    for (const s of later) expect(s.token, s.name).toBe("${{ env.RELEASE_TOKEN || github.token }}");
  });

  test("a dry run builds the non-macOS binaries too", () => {
    const build = step("Build the non-macOS binaries");
    expect(build.if).toBeUndefined();
    for (const t of ["linux-arm64", "linux-x64", "windows-x64"]) expect(build.run).toContain(t);
  });
});
