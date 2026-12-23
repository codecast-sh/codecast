/**
 * Verbs that run on every agent spawn or session start, served from a tiny
 * import graph.
 *
 * index.ts cannot host a cheap path: ES module imports are hoisted, so bun
 * loads and evaluates its whole graph (~640 modules, ~6 MB — every command
 * tree, commander, the browser engine client) before the first statement of
 * the file runs. That was ~0.6 s idle and 1–3 s under load for a wrapper whose
 * only job is to exec claude in place. main.ts (the process entry) calls this
 * BEFORE importing index.js, so a claimed verb pays only for the modules it
 * needs. index.ts calls it too, so `bun src/index.ts <verb>` from an older
 * wrapper script keeps working — just at the old cost.
 *
 * Every branch here must reach its module through a dynamic import(): a static
 * import in this file would be paid by every verb, and in the compiled binary
 * the import() is what keeps index.js's bundle lazy.
 */

/**
 * git invoking the credential helper: `cast git-credential get|store|erase`,
 * exactly as the configured helper value spells it (cloud/hostGit.ts).
 *
 * git reads the helper's stdout as the credential and refuses one whose first
 * line is not a key it knows, so anything else this process prints — the
 * auto-update notice above all — fails every fetch and every push on the host.
 * The verb therefore bypasses the CLI's lifecycle the way `_build-id` does.
 * `--why`, and a human typing the verb, still go through the full CLI: nothing
 * is reading that output as a protocol.
 */
export function isCredentialHelperFastPath(argv: string[]): boolean {
  return argv[2] === "git-credential" && argv.length === 4 && ["get", "store", "erase"].includes(argv[3]!);
}

/** A SessionStart hook verb, bare or with `--client <client>`. */
function isSessionStartVerb(argv: string[], verb: string): boolean {
  return argv[2] === verb && (argv.length === 3 || (argv.length === 5 && argv[3] === "--client"));
}

/** The stable-context hook's detached half: `cast _stable-context-after <job file>`. */
export const STABLE_CONTEXT_AFTER_VERB = "_stable-context-after";
/** After stable-feed-rest.sh printed its part of a folder's block: `cast _stable-context-served <key> <session id>`. */
export const STABLE_CONTEXT_SERVED_VERB = "_stable-context-served";

/** Set to "org" by stable-feed.sh for its `codecast stable-context`, when stable-feed-rest.sh prints the rest. */
export const STABLE_CONTEXT_PART_ENV = "CODECAST_STABLE_PART";

/**
 * Which part of the stable context this process prints: the org block, the
 * rest, or both in one text. The two hooks ask in different ways so that a CLI
 * from before the split, which knows neither, still answers once: it ignores
 * the variable and prints everything, and refuses the option and prints nothing.
 */
export function stableContextPart(argv: string[], env: Record<string, string | undefined> = process.env): "org" | "rest" | undefined {
  if (argv[3] === "--part") return argv[4] === "rest" ? "rest" : undefined;
  return argv.length === 3 && env[STABLE_CONTEXT_PART_ENV] === "org" ? "org" : undefined;
}

export function isStableContextFastPath(argv: string[]): boolean {
  return isSessionStartVerb(argv, "stable-context") || (argv[2] === "stable-context" && argv.length === 5 && stableContextPart(argv) === "rest");
}

const RELAY_HOOK_COMMANDS: readonly string[] = ["register", "unregister", "relay"];

export function isRelayHookArgv(argv: readonly string[]): boolean {
  return RELAY_HOOK_COMMANDS.includes(argv[2] ?? "");
}

export function messagingOnly(config: { messaging_only?: boolean } | null | undefined): boolean {
  return config?.messaging_only === true;
}

/** Why `cast start` (and the installer, which runs it) starts nothing here. */
export const MESSAGING_ONLY_NO_DAEMON_MESSAGE =
  "This machine is messaging-only, so the full daemon does not run here: cast relay delivers its messages. To run the daemon, set cast config messaging_only false.";

export function isTaskContextFastPath(argv: string[]): boolean {
  return isSessionStartVerb(argv, "_task-context");
}

/** Runs the verb when argv names a hot-path verb. Returns true when claimed
 *  (the caller must then load nothing else); false hands off to the full CLI. */
export function runFastPath(argv: string[]): boolean {
  const fail = (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(127);
  };
  if (argv[2] === "_agent-prompt") {
    import("./agentPrompt.js").then(({ runAgentPrompt }) => runAgentPrompt(argv.slice(3))).catch(fail);
    return true;
  }
  if (argv[2] === "_disclaimed") {
    // Agent-launch wrapper (see disclaim.ts): exec the rest of argv as a TCC
    // self-responsible process so privacy prompts name the agent, not codecast.
    import("./disclaim.js")
      .then(({ runDisclaimed }) => runDisclaimed(argv.slice(3)))
      .catch(fail);
    return true;
  }
  if (argv[2] === "_claude-sdk-host") {
    // One Claude SDK session's long lived host (claudeSdk/host.ts), started by
    // the daemon as its own launchd job.
    import("./claudeSdk/host.js").then(({ claudeSdkHostMain }) => claudeSdkHostMain(argv.slice(3))).catch(fail);
    return true;
  }
  if (argv[2] === "_build-id" || (argv[2] === "--" && argv[3] === "_build-id")) {
    // Prints the build id of the daemon code this executable carries. The
    // update paths run it on the FRESHLY INSTALLED executable to decide whether
    // the daemon needs bouncing, so it has to be cheap and side effect free:
    // no commander, no preAction, no ensureDaemonRunning, no update check.
    // daemonBuildId.ts imports nothing, so this costs one tiny module.
    import("./daemonBuildId.js")
      .then(({ DAEMON_BUILD_ID }) => console.log(DAEMON_BUILD_ID))
      .catch(fail);
    return true;
  }
  if (argv[2] === "_boot-bytes") {
    // How many bytes of JavaScript this executable parses before it picks a
    // verb. `import.meta.url` inside a compiled binary names this module in
    // bun's embedded filesystem, so statting it IS the number (ct-49751).
    // `bun build --compile --splitting` leaves that module holding this file
    // and nothing else — 3,211 bytes in the release shape on bun 1.4.4,
    // darwin-arm64, 4,959 without --minify. Without splitting bun concatenates
    // the whole CLI into it and the same probe reads 5,679,974, which is what
    // the release check refuses. Nothing outside a compiled artifact can
    // observe this: the chunking exists only in one.
    Promise.all([import("node:fs"), import("node:url")])
      .then(([fs, url]) => console.log(fs.statSync(url.fileURLToPath(import.meta.url)).size))
      .catch(fail);
    return true;
  }
  if (argv[2] === "_computer-helper-tar") {
    // Why: the `codecast computer.app` tar rides in as a bundled file asset, so
    // the ONLY place its bytes can be observed is a compiled binary at runtime.
    // The release scripts run this on the built artifact to prove the asset
    // survived `bun build --compile` and to record the helper's sha256 in the
    // artifact manifest (ct-49524). Prints the sha256, or "none" when this
    // build carries no helper; writes the bytes to argv[3] when given. Lives
    // beside `_build-id` for the same reason: no commander, no daemon, two
    // tiny modules.
    Promise.all([import("./computer/helperPayload.js"), import("node:crypto"), import("node:fs")])
      .then(([{ computerHelperTar }, crypto, fs]) => {
        const tar = computerHelperTar();
        if (!tar) return console.log("none");
        if (argv[3]) fs.writeFileSync(argv[3], tar);
        console.log(crypto.createHash("sha256").update(tar).digest("hex"));
      })
      .catch(fail);
    return true;
  }
  if (argv[2] === "computer") {
    // An agent runs `cast computer` once per step, so the CLI around the helper
    // request is paid on every step. Through index.ts that was 1.2 to 1.6 s of
    // module evaluation plus a token decrypt (an ioreg spawn and a scrypt) for
    // the per-command server log. computer/entry.ts parses the one group the
    // way index.ts would, policy guard included, and loads nothing else.
    import("./computer/entry.js").then(({ runComputerEntry }) => runComputerEntry(argv)).catch(fail);
    return true;
  }
  if (argv[2] === "_session-trailer") {
    // Claude Code PreToolUse hook (sessionTrailerHook.ts). Stdout is read as
    // the hook's JSON answer, so nothing else may print: no Commander, no
    // preAction logging or daemon startup, no update check. Any failure is
    // silence, which leaves the agent's command as it was.
    import("./sessionTrailer.js")
      .then(({ runSessionTrailerHook }) => runSessionTrailerHook())
      .catch(() => process.exit(0));
    return true;
  }
  if (argv[2] === "_history-priorities") {
    // Claude Code PreToolUse hook on an agent's `git log` / `git blame` of a
    // file (sessionTrailerHook.ts, historyPriorities.ts). Stdout is the hook's
    // JSON answer or nothing; any failure is silence, and the command runs as typed.
    Promise.all([import("./historyPriorities.js"), import("./config/readAuthConfig.js")])
      .then(([hook, cfg]) => hook.runHistoryPrioritiesHook(argv[3], cfg.readAuthConfig(cfg.defaultConfigDir()) ?? {}))
      .catch(() => {})
      .finally(() => process.exit(0));
    return true;
  }
  if (isCredentialHelperFastPath(argv)) {
    // Stdout must be exactly the credential lines (or empty): no commander, no
    // preAction logging or daemon startup, no update check. The module answers
    // and exits the process itself; a failure to load is a refusal, and a
    // refusal is silence plus exit 1, which is how git is told to try the next
    // helper.
    import("./cloud/gitCredential.js")
      .then(({ runHostGitCredential }) => runHostGitCredential(argv[3]))
      .catch(() => process.exit(1));
    return true;
  }
  if (isStableContextFastPath(argv)) {
    // SessionStart hook. Stdout must be exactly one stable-context block (or
    // empty): no Commander, no preAction logging or daemon startup, no update
    // check, no config migration write. The agent waits for this process to
    // exit, so it exits as soon as the block is written, leaving any read it
    // no longer needs behind.
    Promise.all([import("./stableContext.js"), import("./config/readAuthConfig.js")])
      .then(([hook, cfg]) =>
        hook.runStableContextHook(
          cfg.readAuthConfig(cfg.defaultConfigDir()),
          hook.parseStableHookClient(argv[4]),
          stableContextPart(argv),
        ),
      )
      .catch(() => {})
      .finally(() => process.exit(0));
    return true;
  }
  if (argv[2] === STABLE_CONTEXT_SERVED_VERB && argv.length === 5) {
    Promise.all([import("./stableContext.js"), import("./config/readAuthConfig.js")])
      .then(([hook, cfg]) => hook.runStableContextServed(cfg.readAuthConfig(cfg.defaultConfigDir()), argv[3], argv[4]))
      .catch(() => {})
      .finally(() => process.exit(0));
    return true;
  }
  if (argv[2] === STABLE_CONTEXT_AFTER_VERB && argv.length === 4) {
    // The hook's detached half (stableContext.ts startStableContextAfter).
    Promise.all([import("./stableContext.js"), import("./config/readAuthConfig.js")])
      .then(([hook, cfg]) => hook.runStableContextAfter(cfg.readAuthConfig(cfg.defaultConfigDir()), argv[3]))
      .catch(() => {})
      .finally(() => process.exit(0));
    return true;
  }
  if (isTaskContextFastPath(argv)) {
    // SessionStart hook after compaction or a resume (taskContextHook.ts).
    // Same contract as stable-context: stdout is the block or nothing.
    Promise.all([import("./taskContextHook.js"), import("./stableContext.js"), import("./config/readAuthConfig.js")])
      .then(([hook, stable, cfg]) => {
        let unreadable: string | undefined;
        const config = cfg.readAuthConfig(cfg.defaultConfigDir(), { onUnreadable: (message) => { unreadable = message; } });
        return hook.runTaskContextHook(config, stable.parseStableHookClient(argv[4]), unreadable);
      })
      // A throw outside the read still leaves its line in task-context.log.
      // When the hook module itself cannot load, the exit code makes the
      // hook script write that line instead. Stdout stays empty either way.
      .catch((err) =>
        import("./taskContextHook.js")
          .then((hook) => hook.logFailure(undefined, `_task-context failed: ${err instanceof Error ? err.message : String(err)}`))
          .catch(() => { process.exitCode = 1; }),
      );
    return true;
  }
  return false;
}
