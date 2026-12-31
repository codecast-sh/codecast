// Pins the two release workflows against the properties that make the `cast
// computer` helper safe to ship (ct-49524).
//
// The helper is a separately signed app bundle that lives INSIDE the darwin CLI
// binaries. Nothing in the working tree shows it is there — the payload file is
// empty in a checkout — and the workflows can only be exercised by cutting a
// real release. So the invariants are pinned here: the helper is built once
// before the binaries, verified against the signing certificate the repo
// secrets hold, recorded in the manifest as part of each darwin artifact's
// identity, and refused by finalize when that record is missing, foreign, or
// disagrees between the two darwin builds.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

type Workflow = { jobs: Record<string, { steps: any[] }> };
const read = async (file: string) =>
  Bun.YAML.parse(await Bun.file(new URL(`../../.github/workflows/${file}`, import.meta.url)).text()) as Workflow;

// Bun's YAML parser: no dependency, and the same runtime CI pins.
const cut = await read("cut-cli-release.yml");
const finalize = await read("finalize-cli-release.yml");
const script = (file: string) => Bun.file(new URL(`../../packages/cli/scripts/${file}`, import.meta.url)).text();
const binaries = await script("build-binaries.sh");
const deploy = await script("deploy.sh");

const steps = cut.jobs.build.steps;
const names: string[] = steps.map((step) => step.name ?? step.uses);
const at = (name: string) => {
  const index = names.indexOf(name);
  expect(index, `step "${name}"`).toBeGreaterThan(-1);
  return index;
};
const step = (name: string) => steps[at(name)];

const BUILD = "Build and sign the binaries";
const VERIFY_CLI = "Verify the signatures and embedded version";
const VERIFY_HELPER = "Verify the embedded cast computer helper";
const MANIFEST = "Write the artifact manifest";
const DISPATCH = "Dispatch the finalize workflow";

describe("the builder verifies the helper it embedded", () => {
  test("it runs the tested script, not an inline reimplementation", () => {
    // codesign, spctl and the tar unpack live in the script, where they are
    // graded by the same function the CLI uses before it swaps a helper in.
    const run = step(VERIFY_HELPER).run;
    expect(run).toContain("bun scripts/computer-helper-release.ts verify ../web/binaries");
    expect(run).not.toContain("codesign");
    expect(run).not.toContain("spctl");
  });

  test("it holds the helper to the certificate the repo secrets carry", () => {
    const run = step(VERIFY_HELPER).run;
    expect(run).toContain('--identity "$CODECAST_SIGN_IDENTITY"');
    expect(run).toContain('--team "$SIGN_TEAM_ID"');
    expect(run).toContain('--version "$RELEASE_VERSION"');
    // The same identity the darwin CLI binaries are signed under, so a rotated
    // certificate cannot leave the helper signed by the old one.
    expect(step(VERIFY_CLI).run).toContain("Authority=$CODECAST_SIGN_IDENTITY");
  });

  test("it runs on the built artifacts, before anything records or ships them", () => {
    expect(at(BUILD)).toBeLessThan(at(VERIFY_HELPER));
    expect(at(VERIFY_HELPER)).toBeLessThan(at(MANIFEST));
    expect(at(MANIFEST)).toBeLessThan(at(DISPATCH));
  });
});

describe("both release paths build the helper once", () => {
  test("the workflow builds through the shared script, so CI and the laptop ship the same helper", () => {
    expect(step(BUILD).run).toContain("./scripts/build-binaries.sh");
    expect(deploy).toContain("./scripts/build-binaries.sh");
  });

  test("one build, before the compile targets, handed to every target by env", () => {
    // A tar records mtimes, so a per-target build would give darwin-arm64 and
    // darwin-x64 different helpers and no single hash could identify one.
    const build = binaries.indexOf("computer-helper-release.ts build");
    const loop = binaries.indexOf('for target in "${targets[@]}"');
    expect(build).toBeGreaterThan(-1);
    expect(build).toBeLessThan(loop);
    expect(binaries).toContain("export CODECAST_COMPUTER_HELPER_TAR=");
  });

  test("the same script verifies the result after the darwin binaries are signed", () => {
    expect(binaries.indexOf("Signing macOS binaries")).toBeLessThan(binaries.indexOf("computer-helper-release.ts verify"));
  });
});

describe("the manifest carries the helper as part of the darwin artifacts", () => {
  const run = step(MANIFEST).run;

  test("the hash comes from the verify step's record, not a fresh hash of a file", () => {
    expect(run).toContain(`'.artifacts[$artifact] // "none"' computer-helper.json`);
  });

  test("only an artifact that carries a helper gets the field", () => {
    expect(run).toContain('(if $helper == "none" then {} else {computer_helper_sha256: $helper} end)');
  });

  test("the record reaches finalize inside the dispatched manifest", () => {
    expect(step(DISPATCH).run).toContain('-f "artifact_manifest=$(cat "$RUNNER_TEMP/release-manifest.json")"');
  });
});

describe("finalize refuses a manifest that misdescribes the helper", () => {
  const validate = (finalize.jobs.finalize.steps as any[]).find((s) => s.name === "Validate immutable release identity and source");

  test("a darwin entry must name a helper", () => {
    expect(validate.run).toContain("for artifact in codecast-darwin-arm64 codecast-darwin-x64; do");
    expect(validate.run.replace(/\s+/g, " ")).toContain(
      `'.artifacts[$artifact].computer_helper_sha256 | type == "string" and test("^[0-9a-f]{64}$")'`,
    );
  });

  test("one helper per release: both darwin entries must agree", () => {
    expect(validate.run).toContain("the two darwin artifacts carry different cast computer helpers");
  });
});

describe("only darwin is built on the Mac; finalize builds the rest on Linux", () => {
  test("GitHub overlaps Swift with install, waits for both and propagates either failure", () => {
    const run = step("Install dependencies").run;
    expect(run).toContain("bun install --frozen-lockfile");
    for (const scenario of ["success", "install", "swift", "codecast"]) {
      const result = Bun.spawnSync(["bash", "-c", `
        bun() {
          if [[ "$1" == install ]]; then
            if [[ "$RELEASE_RUNNER" != codecast ]]; then
              [[ -n "$helper_pid" ]] || return 3
              echo "install alongside helper"
            fi
            [[ "$SCENARIO" != install ]]
          elif [[ "$1" == packages/cli/scripts/compile-computer-helper.ts ]]; then
            echo "compiled"
            [[ "$SCENARIO" != swift ]]
          else
            return 4
          fi
        }
        ${run}
      `], { env: { SCENARIO: scenario, RELEASE_RUNNER: scenario === "codecast" ? "codecast" : "" } });
      expect(result.exitCode === 0).toBe(scenario === "success" || scenario === "codecast");
      const lines = result.stdout.toString().trim().split("\n").sort();
      expect(lines).toEqual(scenario === "codecast" ? [""] : ["compiled", "install alongside helper"]);
    }
  });

  test("the imsg and Darwin uploads overlap and both must finish successfully", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const run = step("Upload the staging objects to R2").run;
    for (const failure of ["none", "imsg", "darwin"]) {
      const root = mkdtempSync(join(tmpdir(), "cut-upload-"));
      try {
        mkdirSync(join(root, "packages/web/binaries"), { recursive: true });
        mkdirSync(join(root, "packages/cli/scripts"), { recursive: true });
        writeFileSync(join(root, "packages/cli/scripts/imsg-upload.sh"), `#!/bin/bash
          touch "$RUNNER_TEMP/imsg"
          for ((i=0; i<100; i++)); do
            [[ -f "$RUNNER_TEMP/darwin" ]] && break
            sleep 0.02
          done
          [[ -f "$RUNNER_TEMP/darwin" ]] || exit 2
          touch "$RUNNER_TEMP/finished"
          [[ "$FAILURE" != imsg ]]
        `, { mode: 0o755 });
        const result = Bun.spawnSync(["bash", "-c", `
          sleep() { :; }
          bun() {
            for ((i=0; i<100; i++)); do
              [[ -f "$RUNNER_TEMP/imsg" ]] && break
              /bin/sleep 0.02
            done
            [[ -f "$RUNNER_TEMP/imsg" ]] || return 2
            touch "$RUNNER_TEMP/darwin"
            [[ "$FAILURE" != darwin ]]
          }
          ${run}
        `], {
          cwd: root,
          env: { ...process.env, GITHUB_ENV: join(root, "env"), RUNNER_TEMP: root, RELEASE_VERSION: "1.2.3", R2_BUCKET: "test", FAILURE: failure },
        });
        expect(existsSync(join(root, "finished")), result.stderr.toString() + failure).toBe(true);
        expect(result.exitCode === 0).toBe(failure === "none");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 15000);

  test("the cut builds, records and stages the darwin pair alone", () => {
    expect(step(BUILD).run).toContain('CODECAST_BUILD_TARGETS="darwin-arm64 darwin-x64" ./scripts/build-binaries.sh');
    expect(step(MANIFEST).run).toContain("for artifact in codecast-darwin-arm64 codecast-darwin-x64; do");
    const upload = step("Upload the staging objects to R2").run;
    expect(upload).toContain("staging-delta.ts pack codecast-darwin-arm64 codecast-darwin-x64");
    expect(upload).toContain('"$staging/codecast-darwin-arm64.zst=codecast-darwin-arm64.zst"');
    expect(upload).not.toMatch(/linux|windows/);
  });

  test("finalize builds the other three with the builder's imsg pin and adds them to the manifest", () => {
    const build = (finalize.jobs.finalize.steps as any[]).find((s) => s.name === "Build the non-macOS binaries").run as string;
    expect(build).toContain("CODECAST_IMSG_PIN=$(jq -c '.imsg // empty' $RUNNER_TEMP/release-expected.json)");
    expect(build).toContain("'.artifacts[$artifact] = {sha256: $sha, size: $size}'");
  });

  test("finalize prepares once on current sources and still builds all targets on older sources", async () => {
    const build = finalize.jobs.finalize.steps.find(s => s.name === "Build the non-macOS binaries").run as string;
    const loop = build.slice(build.indexOf("targets=("), build.indexOf('bun "$GITHUB_WORKSPACE'));
    for (const current of [false, true]) {
      const result = Bun.spawnSync(["bash", "-c", `
        set -euo pipefail
        output_root=out
        bun() { echo "$*"; }
        ${loop.replace("scripts/build-with-native.ts", "/dev/stdin")}
      `], { stdin: Buffer.from(current ? await script("build-with-native.ts") : "") });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const calls = result.stdout.toString().trim().split("\n");
      expect(calls).toHaveLength(current ? 1 : 3);
      for (const call of calls) expect(call).toContain("--minify --sourcemap");
      for (const file of ["linux-arm64", "linux-x64", "windows-x64.exe"]) {
        expect(calls.join(" ")).toContain("=out/codecast-" + file);
      }
    }
  }, 30000);

  test("build-binaries.sh builds only the targets named, and leaves no other target's binary behind", () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const start = binaries.indexOf("all_targets=(");
    const end = binaries.indexOf("\ndone\n", binaries.indexOf('for target in "${targets[@]}"')) + 6;
    const root = mkdtempSync(join(tmpdir(), "build-targets-"));
    try {
      const out = join(root, "out");
      mkdirSync(out);
      writeFileSync(join(out, "codecast-linux-x64"), "stale");
      // The compile step itself, stubbed to touch its --outfile.
      const loop = `
        bun() {
          echo "compile"
          for arg in "$@"; do
            case "$arg" in
              --outfile=*|--also-darwin-x64=*) : > "\${arg#*=}" ;;
            esac
          done
        }
        ${binaries.slice(start, end)}`;
      const run = (targets?: string) => Bun.spawnSync(["bash", "-c", `set -e\nOUTPUT_DIR=${out}\n${loop}`], {
        env: { ...process.env, ...(targets === undefined ? {} : { CODECAST_BUILD_TARGETS: targets }) },
      });
      const pair = run("darwin-arm64 darwin-x64");
      expect(pair.exitCode).toBe(0);
      expect(pair.stdout.toString().split("\n").filter(line => line === "compile")).toHaveLength(1);
      expect(readdirSync(out).sort()).toEqual(["codecast-darwin-arm64", "codecast-darwin-x64"]);
      expect(run().exitCode).toBe(0);
      expect(readdirSync(out).sort()).toEqual(["codecast-darwin-arm64", "codecast-darwin-x64", "codecast-linux-arm64", "codecast-linux-x64", "codecast-windows-x64.exe"]);
      expect(run("darwin-arm64 freebsd-x64").exitCode).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the builder builds the commit it was dispatched on", () => {
  test("checkout pins github.sha, never the moving main branch (ct-93387)", () => {
    // A macOS job can wait many minutes for a runner. Checking out `main` at job
    // start built whatever landed in that window, shipping code the release
    // did not cut.
    const checkout = steps.find((s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"));
    expect(checkout?.with?.ref).toBe("${{ inputs.source_commit || github.sha }}");
  });

  test("a named source commit must be a full sha on main (ct-102056)", () => {
    const resolve = steps.find((s) => s.name === "Resolve the release identity");
    expect(resolve.env.REQUESTED_SOURCE).toBe("${{ inputs.source_commit }}");
    expect(resolve.run).toContain("^[0-9a-f]{40}$");
    expect(resolve.run).toContain('git merge-base --is-ancestor "$REQUESTED_SOURCE" origin/main');
  });
});

describe("only main ships", () => {
  // Every workflow that names a secret, so a new one is held to it as well.
  const dir = new URL("../../.github/workflows/", import.meta.url);
  const holding = readdirSync(dir).filter((f) => /\$\{\{\s*secrets\./.test(readFileSync(new URL(f, dir), "utf8")));

  test("the workflows that hold secrets are the release ones", () => {
    expect(holding.sort()).toEqual([
      "build-mdm-pkg.yml", "cut-cli-release.yml", "cut-desktop-release.yml", "cut-extension-release.yml", "finalize-cli-release.yml",
    ]);
  });

  test("a job in one runs on main alone, dry runs too, and takes its secrets from the release environment", () => {
    for (const file of holding) {
      const jobs = (Bun.YAML.parse(readFileSync(new URL(file, dir), "utf8")) as { jobs: Record<string, any> }).jobs;
      for (const [name, job] of Object.entries(jobs)) {
        expect(job.if, `${file} ${name}`).toBe("github.ref == 'refs/heads/main'");
        expect(job.environment, `${file} ${name}`).toBe("release");
      }
    }
  });
});

describe("the cut on codecast's own Mac (vars.CLI_RELEASE_RUNNER == 'codecast')", () => {
  test("the driver, not the job, starts finalize there", () => {
    expect(step(DISPATCH).if).toBe("${{ !inputs.dry_run && vars.CLI_RELEASE_RUNNER != 'codecast' }}");
  });

  test("a Mac that outlives the job gets its keychain search list back", () => {
    expect(step("Import the signing identity into a throwaway keychain").run).toContain('> "$RUNNER_TEMP/keychains-before"');
    expect(step("Remove the signing keychain").run).toContain('security list-keychains -d user -s $(cat "$RUNNER_TEMP/keychains-before")');
  });

  test("signs with the Mac's own login keychain and never imports a certificate there", () => {
    const own = step("Use the signing Mac's login keychain");
    expect(own.if).toBe("vars.CLI_RELEASE_RUNNER == 'codecast'");
    expect(own.run).toContain('echo "HOME=$home" >> "$GITHUB_ENV"');
    expect(own.run).toContain("security find-identity -v -p codesigning");
    expect(step("Import the signing identity into a throwaway keychain").if).toBe("vars.CLI_RELEASE_RUNNER != 'codecast'");
    expect(at("Use the signing Mac's login keychain")).toBeLessThan(at("Build and sign the binaries"));
  });

  test("the release config grants no signing secret and keeps the app-copying tests off the person's Mac", async () => {
    const { parseCiConfig } = await import("../../packages/shared/contracts/ciConfig.ts");
    const parsed = parseCiConfig(Bun.TOML.parse(await Bun.file(new URL("../../.codecast/release/cut.toml", import.meta.url)).text()));
    if (!("config" in parsed)) throw new Error(parsed.problems.join("; "));
    const { config } = parsed;
    expect(Object.keys(config.secrets).filter((s) => s.startsWith("MACOS_SIGN"))).toEqual([]);
    const skipped = Object.keys(config.jobs.build!.skip_steps ?? {});
    expect(skipped).toContain("Verify macOS agent browser branding");
    // A skip naming a step the workflow no longer has would silently skip nothing.
    for (const name of skipped) expect(step(name)).toBeDefined();
  });

  test("the release reads main and its tags from GitHub there, before it resolves its identity", () => {
    const github = step("Read main and tags from GitHub");
    expect(github.if).toBe("vars.CLI_RELEASE_RUNNER == 'codecast'");
    expect(github.run).toContain('git remote set-url origin "https://github.com/$GITHUB_REPOSITORY.git"');
    expect(at("Read main and tags from GitHub")).toBeLessThan(at("Resolve the release identity"));
  });

  test("the driver reads the upload's start time beside the manifest", () => {
    expect(step("Upload the staging objects to R2").run).toContain('echo "$uploaded_after" > "$RUNNER_TEMP/uploaded-after"');
  });
});

describe("the live launch check on an Apple silicon Mac (check-cli-mac-launch.yml)", () => {
  test("a cut never swaps the default keychain or waits for the launch test", () => {
    const text = JSON.stringify(steps);
    expect(text).not.toContain("test-browser-branding.ts");
    expect(text).not.toContain("default-keychain");
  });

  test("starts the published arm64 binary, checked against its hash, and drives Chrome with it", async () => {
    const launch = (Bun.YAML.parse(await Bun.file(new URL("../../.github/workflows/check-cli-mac-launch.yml", import.meta.url)).text()) as any).jobs.launch;
    expect(launch["runs-on"]).toBe("macos-15");
    const run = (name: string): string => launch.steps.find((s: any) => s.name === name).run;
    expect(run("Download the released binary")).toContain("shasum -a 256 -c -");
    expect(run("Start it")).toContain('bun scripts/verify-no-autoload.ts "$CLI"');
    const browser = run("Launch the agent's Chrome");
    expect(browser).toContain('bun scripts/test-browser-branding.ts "$CLI"');
    expect(browser.indexOf("default-keychain-before")).toBeLessThan(browser.indexOf('security default-keychain -d user -s "$browser_keychain"'));
  });
});

describe("the version lives on the tag (ct-112573)", () => {
  /** The identity step against an origin holding `tags`, a latest.json naming `latest`, and the inputs given. */
  async function resolve(opts: { tags: string[]; latest: string; version?: string; originGone?: boolean }) {
    const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const root = mkdtempSync(join(tmpdir(), "cut-version-"));
    const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...a]).stdout.toString().trim();
    try {
      git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
      git(root, "clone", "-q", join(root, "origin.git"), "work");
      const work = join(root, "work");
      git(work, "commit", "-q", "--allow-empty", "-m", "c");
      for (const t of opts.tags) git(work, "tag", t);
      git(work, "push", "-q", "--tags", "origin", "HEAD:main");
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "curl"), `#!/bin/sh\necho '{"version":"${opts.latest}"}'\n`, { mode: 0o755 });
      const env = join(root, "env");
      // An origin that cannot be read once the checkout is made (GitHub down, a lost token).
      if (opts.originGone) git(work, "remote", "set-url", "origin", join(root, "gone.git"));
      const child = Bun.spawn(["bash", "-c", step("Resolve the release identity").run], {
        cwd: work,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_ENV: env, REQUESTED_SOURCE: "", REQUESTED_VERSION: opts.version ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      let written = "";
      try { written = readFileSync(env, "utf8"); } catch {}
      return { code, out, version: /RELEASE_VERSION=(.*)/.exec(written)?.[1] ?? null };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("the driver's version is cut as given", async () => {
    expect(await resolve({ tags: ["v1.1.10"], latest: "1.1.10", version: "1.1.14" })).toMatchObject({ code: 0, version: "1.1.14" });
  });

  test("with none given (GitHub's fallback), one past the highest of the tags and latest.json, by number not by text", async () => {
    expect(await resolve({ tags: ["v1.1.9", "v1.1.10", "v1.0.99"], latest: "1.1.8" })).toMatchObject({ code: 0, version: "1.1.11" });
    expect(await resolve({ tags: ["v1.1.9"], latest: "1.1.12" })).toMatchObject({ code: 0, version: "1.1.13" });
  });

  test("tags that cannot be read stop the cut, rather than counting from latest.json alone", async () => {
    expect(await resolve({ tags: ["v1.1.20"], latest: "1.1.9", originGone: true })).toMatchObject({ code: 128, version: null });
  });

  test("a version whose tag exists is refused", async () => {
    expect(await resolve({ tags: ["v1.1.10"], latest: "1.1.9", version: "1.1.10" })).toMatchObject({ code: 1, out: expect.stringContaining("tag v1.1.10 already exists") });
  });

  test("nothing reads or bumps main's package.json version, and finalize is dispatched without a predecessor", () => {
    expect(step("Resolve the release identity").run).not.toContain("packages/cli/package.json");
    expect(JSON.stringify(cut)).not.toContain("previous_version");
    expect(JSON.stringify(finalize)).not.toContain("previous_version");
  });

  test("staging objects go under the version's own prefix, where finalize reads them", () => {
    expect(step("Upload the staging objects to R2").run).toContain('staging="cli/staging/v$RELEASE_VERSION"');
    const fin = (name: string) => finalize.jobs.finalize.steps.find((s: any) => s.name === name).run as string;
    expect(fin("Wait for the two darwin staging objects")).toContain('--key "cli/staging/v$RELEASE_VERSION/$artifact"');
    expect(fin("Wait for the two darwin staging objects")).toContain("for artifact in codecast-darwin-arm64.zst codecast-darwin-x64.zst; do");
    expect(fin("Download and validate the builder artifacts")).toContain('"s3://$R2_BUCKET/cli/staging/v$RELEASE_VERSION/$artifact.zst"');
  });
});

describe("the laptop release (packages/cli/scripts/deploy.sh) picks its version (ct-112573)", () => {
  /** deploy.sh's version block, from its checkout at HEAD against an origin with `tags` and a latest.json from `latest`. */
  async function version(opts: { tags: string[]; latest: { version: string; source: "head" | "parent" | "newer" }; originGone?: boolean }) {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const start = deploy.indexOf("# The version lives on its release tag");
    const end = deploy.indexOf('bun "$REPO_ROOT/scripts/ci/release-version-gate.ts"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const root = mkdtempSync(join(tmpdir(), "deploy-version-"));
    const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...a]).stdout.toString().trim();
    try {
      git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
      git(root, "clone", "-q", join(root, "origin.git"), "work");
      const work = join(root, "work");
      git(work, "commit", "-q", "--allow-empty", "-m", "p");
      const parent = git(work, "rev-parse", "HEAD");
      git(work, "commit", "-q", "--allow-empty", "-m", "h");
      const head = git(work, "rev-parse", "HEAD");
      git(work, "commit", "-q", "--allow-empty", "-m", "n");
      const newer = git(work, "rev-parse", "HEAD");
      for (const t of opts.tags) git(work, "tag", t);
      git(work, "push", "-q", "--tags", "origin", "HEAD:main");
      git(work, "checkout", "-q", head);
      if (opts.originGone) git(work, "remote", "set-url", "origin", join(root, "gone.git"));
      const bin = join(root, "bin");
      mkdirSync(bin);
      const json = join(root, "latest.json");
      writeFileSync(json, JSON.stringify({ version: opts.latest.version, sourceCommit: { head, parent, newer }[opts.latest.source] }));
      writeFileSync(join(bin, "aws"), `#!/bin/sh\ncp "${json}" "$4"\n`, { mode: 0o755 });
      const run = `set -e\nR2_BUCKET=fixture\nR2_ENDPOINT=x\nNO_BUMP=false\nBUMP_TYPE=patch\n${deploy.slice(start, end)}\necho "VERSION=$VERSION"\n`;
      // git fetch of a gone origin fails at the top; a reachable one fetches. Either way the block's own checks decide.
      const child = Bun.spawn(["bash", "-c", run], { cwd: work, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, out: out + err, version: /VERSION=(.*)/.exec(out)?.[1] ?? null };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("one past the highest of the tags and latest.json, from a checkout that holds the public release", async () => {
    expect(await version({ tags: ["v1.1.9", "v1.1.10"], latest: { version: "1.1.10", source: "parent" } })).toMatchObject({ code: 0, version: "1.1.11" });
  });

  test("an older checkout than the public release's source is refused, whatever version it would count", async () => {
    const r = await version({ tags: ["v1.1.10"], latest: { version: "1.1.10", source: "newer" } });
    expect(r).toMatchObject({ code: 1, version: null });
    expect(r.out).toContain("which HEAD");
  });

  test("tags that cannot be read stop it", async () => {
    expect((await version({ tags: ["v1.1.20"], latest: { version: "1.1.9", source: "parent" }, originGone: true })).version).toBeNull();
  });
});

describe("the laptop release names its commit and holds its tag before it publishes (ct-112573)", () => {
  test("latest.json carries sourceCommit, so finalize's and its own forward-by-commit checks keep reading it", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const start = deploy.indexOf("LATEST_JSON=$(cat <<EOF");
    const end = deploy.indexOf("\n)\n", start) + 3;
    expect(start).toBeGreaterThan(-1);
    const dir = mkdtempSync(join(tmpdir(), "deploy-latest-"));
    try {
      for (const a of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64.exe"]) writeFileSync(join(dir, `codecast-${a}`), a);
      const run = `set -e\nVERSION=1.2.4\nSOURCE_SHA=${"a".repeat(40)}\nBINARIES_DIR=${dir}\n${deploy.slice(start, end)}\necho "$LATEST_JSON"\n`;
      const r = Bun.spawnSync(["bash", "-c", run]);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout.toString())).toMatchObject({ version: "1.2.4", sourceCommit: "a".repeat(40) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the tag goes up before any upload, and a tag origin already holds at another commit stops it", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const start = deploy.indexOf("# The release tag on the source commit");
    const end = deploy.indexOf("# Upload binaries");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    // Before the first public write: the binaries, then latest.json.
    expect(end).toBeLessThan(deploy.indexOf('aws s3 cp "$BINARIES_DIR/$filename"'));
    const root = mkdtempSync(join(tmpdir(), "deploy-tag-"));
    const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...a]).stdout.toString().trim();
    try {
      git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
      git(root, "clone", "-q", join(root, "origin.git"), "work");
      const work = join(root, "work");
      git(work, "commit", "-q", "--allow-empty", "-m", "a");
      const a = git(work, "rev-parse", "HEAD");
      git(work, "commit", "-q", "--allow-empty", "-m", "b");
      const b = git(work, "rev-parse", "HEAD");
      git(work, "push", "-q", "origin", "HEAD:main");
      // Another release took v1.2.4 at a.
      git(work, "push", "-q", "origin", `${a}:refs/tags/v1.2.4`);
      const run = (sha: string, version: string) => Bun.spawnSync(["bash", "-c", `set -e\nVERSION=${version}\nSOURCE_SHA=${sha}\n${deploy.slice(start, end)}\necho PASSED`], {
        cwd: work, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      });
      const taken = run(b, "1.2.4");
      expect(taken.exitCode).toBe(1);
      expect(taken.stderr.toString()).toContain("ABORT: pushing tag v1.2.4 failed; nothing is published");
      const fresh = run(b, "1.2.5");
      expect(fresh.exitCode).toBe(0);
      expect(git(root + "/origin.git", "rev-parse", "v1.2.5^{commit}")).toBe(b);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
