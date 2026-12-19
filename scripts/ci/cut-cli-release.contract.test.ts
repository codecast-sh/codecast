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
  const validate = (finalize.jobs.finalize.steps as any[]).find((s) =>
    typeof s.run === "string" && s.run.includes("artifact manifest must contain exactly five entries"),
  );

  test("a darwin entry must name a helper", () => {
    expect(validate).toBeDefined();
    expect(validate.run).toContain("codecast-darwin-*)");
    expect(validate.run.replace(/\s+/g, " ")).toContain(
      `'.artifacts[$artifact].computer_helper_sha256 | type == "string" and test("^[0-9a-f]{64}$")'`,
    );
  });

  test("a linux or windows entry must not", () => {
    expect(validate.run).toContain(`'.artifacts[$artifact] | has("computer_helper_sha256") | not'`);
  });

  test("one helper per release: both darwin entries must agree", () => {
    expect(validate.run).toContain("the two darwin artifacts carry different cast computer helpers");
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
  test("a dispatch from another branch runs only as a dry run", () => {
    expect((cut.jobs.build as any).if).toBe("github.ref == 'refs/heads/main' || inputs.dry_run");
  });
});

describe("the cut on codecast's own Mac (vars.CLI_RELEASE_RUNNER == 'codecast')", () => {
  test("the driver, not the job, starts finalize there", () => {
    expect(step(DISPATCH).if).toBe("${{ !inputs.dry_run && vars.CLI_RELEASE_RUNNER != 'codecast' }}");
  });

  test("a Mac that outlives the job gets its keychain search list and default keychain back", () => {
    expect(step("Import the signing identity into a throwaway keychain").run).toContain('> "$RUNNER_TEMP/keychains-before"');
    expect(step("Remove the signing keychain").run).toContain('security list-keychains -d user -s $(cat "$RUNNER_TEMP/keychains-before")');
    const browser = step("Verify macOS agent browser branding").run;
    expect(browser).toContain('> "$RUNNER_TEMP/default-keychain-before"');
    expect(browser.indexOf("default-keychain-before")).toBeLessThan(browser.indexOf("security default-keychain -d user -s \"$browser_keychain\""));
    const restore = step("Remove the browser test keychain");
    expect(restore.if).toBe("always()");
    expect(restore.run).toContain('security default-keychain -d user -s "$(cat "$RUNNER_TEMP/default-keychain-before")"');
  });

  test("signs with the Mac's own login keychain and never imports a certificate there", () => {
    const own = step("Use the signing Mac's login keychain");
    expect(own.if).toBe("vars.CLI_RELEASE_RUNNER == 'codecast'");
    expect(own.run).toContain('echo "HOME=$home" >> "$GITHUB_ENV"');
    expect(own.run).toContain("security find-identity -v -p codesigning");
    expect(step("Import the signing identity into a throwaway keychain").if).toBe("vars.CLI_RELEASE_RUNNER != 'codecast'");
    expect(at("Use the signing Mac's login keychain")).toBeLessThan(at("Build and sign the binaries"));
  });

  test("the release config grants no signing secret and keeps the keychain-swapping test off the person's Mac", async () => {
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

describe("the version lives on the tag (ct-112573)", () => {
  /** The identity step against an origin holding `tags`, a latest.json naming `latest`, and the inputs given. */
  async function resolve(opts: { tags: string[]; latest: string; version?: string }) {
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
    expect(fin("Wait for all five mutable staging objects")).toContain('--key "cli/staging/v$RELEASE_VERSION/$artifact"');
    expect(fin("Download and validate the builder artifacts")).toContain('"s3://$R2_BUCKET/cli/staging/v$RELEASE_VERSION/$artifact"');
  });
});
