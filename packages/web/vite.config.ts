import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import { VitePWA } from "vite-plugin-pwa";
import path from "path";
import { sharedResolve, sharedCss } from "./vite.shared";
import { execSync } from "node:child_process";
// By path into the vendored mirror rather than by package name: Vite leaves a
// node_modules import of the config to Node, which will not strip types there.
import { updatePromptVite } from "../../platform/packages/update-prompt/src/build";
import { storeHmrPlugin } from "./plugins/storeHmr";
import { hookRefreshPlugin } from "./plugins/hookRefresh";
import { contentOnlyHmrPlugin } from "./plugins/contentOnlyHmr";
import { handoffBootPlugin } from "./plugins/handoffBoot";
import { designTokensPlugin } from "./plugins/designTokens";
import { colorThemeBootPlugin } from "./plugins/colorThemeBoot";
import { depsCacheGuardPlugin } from "./plugins/depsCacheGuard";
import { castPlayerScriptPlugin } from "./plugins/castPlayerScript";
import { devSignInPlugin } from "./plugins/devSignIn";
import { tailwindInWorker } from "./plugins/tailwindWorker";
import { stallWatchdogPlugin } from "./plugins/stallWatchdog";
import { convexPreconnectPlugin } from "./plugins/convexPreconnect";
import { mcpProxyPlugin } from "./plugins/mcpProxy";
import { frameCheckResponse } from "./server/frameCheck";
import { uiFontPreloadPlugin } from "./plugins/uiFontPreload";
import { precacheScope } from "./plugins/precacheScope";
import { REACT_COMPILER_RUNTIME, reactCompilerBabelPluginOptions, reactCompilerOff } from "./plugins/reactCompiler";
import autoprefixer from "autoprefixer";
import { APP_SHELL_GLOB_IGNORES, APP_SHELL_GLOB_PATTERNS, NAVIGATION_ROUTE } from "./vite.pwa";

const appShell = precacheScope();

// The named chunks of the production build, where the first matching group wins
// (build.rolldownOptions below says why the order matters).
//
// Never a group for mermaid / cytoscape / dagre / d3 / katex / @xyflow. They
// are reached only through dynamic imports (MermaidDiagram and the like), and
// a named group pulls its modules into the static graph of whatever imports
// any of them, which evaluates mermaid on every page and crashes with
// `this.clear is not a function` (a lodash mismatch in mermaid's bundle).
//
// A group takes every static dependency of its modules that no group above it
// claims, so a rule that names a library a lazy route owns drags that library
// into whatever statically imports any module of the rule. Name only what the
// importer really needs.
const nm = (...pkgs: string[]) => (id: string) => pkgs.some((pkg) => id.includes(`/node_modules/${pkg}/`));
const CHUNK_GROUPS: [string, (id: string) => boolean][] = [
  ["vendor", nm("react", "react-dom", "scheduler", "react-router", "use-sync-external-store")],
  ["convex", nm("convex", "@convex-dev/auth")],
  ["ui", (id) => id.includes("/node_modules/@radix-ui/")],
  ["sentry", (id) => id.includes("/node_modules/@sentry/")],
  ["posthog", nm("posthog-js")],
  ["dexie", nm("dexie")],
  // The shell's markdown renderer. Not the Vault's math and raw HTML plugins
  // (components/vault/VaultMarkdown, a lazy route): matched here they took
  // KaTeX and parse5 into boot with them.
  [
    "markdown",
    (id) =>
      /\/node_modules\/(?:react-markdown|rehype-[^/]+|remark-[^/]+|mdast-[^/]+)\//.test(id) &&
      !/\/node_modules\/(?:rehype-katex|rehype-raw|remark-math|mdast-util-math)\//.test(id),
  ],
  // Syntax highlight pipeline, only used inside markdown renderers.
  ["highlight", nm("lowlight", "highlight.js", "prismjs", "refractor")],
  // ProseMirror's document core: the composer's shared draft (lib/sharedDraft.ts)
  // needs only these, on every composer route. Its own chunk, so the editor
  // below is not pulled in with it.
  [
    "prosemirror",
    (id) =>
      /\/node_modules\/@tiptap\/pm\/dist\/(?:model|state|transform)\//.test(id) ||
      /\/node_modules\/prosemirror-(?:model|state|transform|collab)\//.test(id) ||
      id.includes("/node_modules/orderedmap/"),
  ],
  // TipTap and the rest of ProseMirror: the editor itself, which
  // components/MessageInput and the doc views load lazily.
  ["tiptap", (id) => /\/node_modules\/(?:@tiptap\/|prosemirror-|@convex-dev\/prosemirror-sync\/)/.test(id)],
  // No group for jsdiff: the app's diff@8 is boot code and stays with it,
  // while the diff@9 that only @pierre/diffs uses stays in DiffView's lazy
  // graph. A "diff" group caught both and put diff@9 in boot.
];

/**
 * Build identity for drivers (window.__CODECAST_BUILD) and for the running app
 * (/version.json, read by lib/updatePrompt). Railway exposes the commit it
 * built; a local checkout answers git; a tarball with neither says so instead
 * of guessing. @platform/update-prompt adds the release's reload prompt
 * (release-prompt.json, bumped by scripts/release-prompt.ts), bakes the whole
 * identity into __CODECAST_BUILD__ and serves the same object at /version.json.
 */
function buildIdentity(mode: string) {
  let sha = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_SHA || "";
  if (!sha) {
    try {
      sha = execSync("git rev-parse HEAD", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      sha = "unknown";
    }
  }
  return { sha, builtAt: new Date().toISOString(), mode };
}

export default defineConfig(({ mode, command }) => ({
  // Docs shots (lib/docsShots) run a second dev server beside the main one; its
  // pre-bundled deps live apart so neither server rewrites the other's. Inside
  // node_modules/.vite, so a cache purge (vendor-platform.sh) clears both.
  ...(process.env.VITE_DOCS_SHOTS === "1" ? { cacheDir: "node_modules/.vite/docs-shots" } : {}),
  plugins: [
    // Replaces the dev server with a fresh one if its main thread stops running.
    stallWatchdogPlugin(),
    updatePromptVite({ releaseFile: path.resolve(__dirname, "release-prompt.json"), define: "__CODECAST_BUILD__", identity: buildIdentity }),
    // Before react(): gives hooks in plain .ts files a Fast Refresh signature,
    // so editing their hook list remounts consumers instead of crashing them.
    hookRefreshPlugin(),
    // React Compiler, for the files on its allowlist only (plugins/reactCompiler.ts,
    // which also says what a file must not do to join it). REACT_COMPILER=0
    // builds and serves exactly as before. Babel's hook filter is the list,
    // so a production build runs babel on the listed files and on no others.
    ...(reactCompilerOff() ? [] : [babel(reactCompilerBabelPluginOptions())]),
    react(),
    // Lets an edit to a store action hot-swap instead of reloading the whole app.
    storeHmrPlugin(),
    // An edit to a file no window has loaded updates the stylesheet that scans
    // it instead of reloading every window.
    contentOnlyHmrPlugin(),
    // Restarts the server when node_modules/.vite is deleted underneath it
    // (vendor-platform.sh, manual cache purges); without this every dep not
    // yet served answers 504 until someone restarts by hand.
    depsCacheGuardPlugin(),
    // /cast-player.js: the published-page video player, same-origin for the landing page film.
    castPlayerScriptPlugin(),
    // POST /__cast/dev-session: a signed-out dev origin's session for the local `cast` user.
    devSignInPlugin(),
    // Inlines the browser → desktop hand-off gate into <head> so a page bound
    // for the desktop app never boots, and re-injects the boot chunk's
    // modulepreload hints on a normal load.
    handoffBootPlugin(),
    // Puts the family token sheet and the lane flag into <head>, so a cold
    // load of a simple lane page opens on the lane's paper, not the app's splash.
    designTokensPlugin(),
    // The default color theme's variables in <head>, so a device with no
    // cached theme opens on the default palette, not on the stylesheet's.
    colorThemeBootPlugin(),
    // DNS and TLS to the Convex deployment start with the page, not after boot.
    convexPreconnectPlugin(),
    mcpProxyPlugin(),
    // With the Modern style on, its interface face (Instrument Sans) starts
    // with the page, so the first paint does not swap from a fallback.
    uiFontPreloadPlugin(),
    // codecast.sh/a/<slug> is a redirect to the branded artifact document the
    // Convex HTTP action serves (production: Hono route in server/index.ts).
    // Same behavior in dev so the path never falls through to the SPA shell.
    // /api/frame-check answers in dev as server/index.ts does in production.
    {
      name: "frame-check",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith("/api/frame-check")) return next();
          void frameCheckResponse(new URL(req.url, "http://dev").searchParams).then((body) => {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(body));
          });
        });
      },
    },
    {
      name: "artifact-redirect",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const m = req.url?.match(/^\/a\/([A-Za-z0-9]{6,32})(?:[/?#]|$)/);
          if (!m) return next();
          const edge = process.env.ARTIFACT_EDGE_URL || "https://a.codecast.sh";
          const qs = req.url?.split("?")[1];
          res.writeHead(302, { Location: `${edge}/${m[1]}${qs ? `?${qs}` : ""}` });
          res.end();
        });
      },
    },
    // Offline app shell: precache the built app so the SPA boots with zero
    // network — the desktop (Electron) shell loads codecast.sh remotely, so
    // without this an offline launch never even gets HTML. Data comes from
    // the IndexedDB-hydrated store; this only makes the shell itself local.
    // What it precaches is the app the bundle can reach, without the
    // grammar, icon and marketing chunks (plugins/precacheScope.ts).
    appShell.plugin,
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: null, // registered manually from src/boot.tsx after first paint
      manifest: false, // offline shell only; not an installable PWA
      workbox: {
        // Opens a banner's route when one shown through the worker is
        // clicked (lib/desktop.ts showWorkerNotification, ct-108885).
        importScripts: ["/sw-notification-click.js"],
        globPatterns: APP_SHELL_GLOB_PATTERNS,
        globIgnores: APP_SHELL_GLOB_IGNORES,
        manifestTransforms: [appShell.manifestTransform],
        // Boot's common chunk (3.4 MB) is over workbox's 2 MiB default, which
        // would silently drop it from the precache and break offline boot.
        maximumFileSizeToCacheInBytes: 15 * 1024 * 1024,
        // Explicitly off: vite-plugin-pwa fills in "index.html" when unset, and that
        // route answers every navigation from the precache ahead of NAVIGATION_ROUTE.
        navigateFallback: null,
        runtimeCaching: [
          NAVIGATION_ROUTE,
          // Hashed build files the precache leaves out (a grammar, an icon, a
          // marketing page): cached once fetched, so they work offline after
          // first use. Their names change with their content, so a cached one
          // is never stale.
          {
            urlPattern: /\/assets\/[^/]+\.(?:js|css|woff2)$/,
            handler: "CacheFirst",
            options: {
              cacheName: "assets",
              expiration: { maxEntries: 1000, maxAgeSeconds: 30 * 24 * 60 * 60, purgeOnQuotaError: true },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\//,
            handler: "StaleWhileRevalidate",
            options: { cacheName: "google-fonts-css" },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\//,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts-files",
              expiration: { maxEntries: 30, maxAgeSeconds: 365 * 24 * 60 * 60 },
            },
          },
        ],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
      },
    }),
    sentryVitePlugin({
      org: process.env.SENTRY_ORG || "codecast-a2",
      project: process.env.SENTRY_PROJECT || "javascript-react",
      authToken: process.env.SENTRY_AUTH_TOKEN,
      disable: !process.env.SENTRY_AUTH_TOKEN,
    }),
  ],
  resolve: sharedResolve,
  // Dev only: the same plugins as postcss.config.mjs, with Tailwind built in a
  // worker so a slow rebuild never blocks the server's thread. Production
  // builds read postcss.config.mjs as is.
  css:
    command === "serve"
      ? { postcss: { plugins: [tailwindInWorker(path.resolve(__dirname, "tailwind.config.ts")), autoprefixer()] } }
      : sharedCss,
  server: {
    port: 3000,
    host: true,
    allowedHosts: ["local.codecast.sh", "local.1.codecast.sh", "local.2.codecast.sh", "local.3.codecast.sh"],
    // Tests run under bun, never through vite — but a single stray HTTP fetch
    // of a test file (an agent probing the dev server) makes it a permanent
    // orphan module in the graph, and every later save of it broadcasts a
    // full-reload to EVERY connected window (the "popup keeps blinking on
    // local" storm: 40+ of one afternoon's reloads were *.test.ts saves from
    // concurrent agent sessions). Ignore them in the watcher; same for
    // underscore-prefixed scratch .html pages parked in the served root —
    // any html change full-reloads all clients by design.
    watch: {
      ignored: ["**/*.test.ts", "**/*.test.tsx", "**/__tests__/**", "**/_*.html"],
    },
    // NOTE: server.warmup is deliberately omitted. Warming up a 10k-LOC
    // module (ConversationView.tsx) on boot kicks the optimizer into a
    // dep-discovery cycle that races real page requests, producing
    // ERR_CONTENT_LENGTH_MISMATCH on the in-flight transform response and
    // leaving the boot shell stuck at "...". Vite's natural request-driven
    // pipeline plus holdUntilCrawlEnd below is more reliable than warmup
    // for a graph this large.
  },
  // Pre-bundle every heavy CJS/ESM-interop dep that the SPA's entry graph
  // reaches transitively. The goal isn't speed; it's stability: the optimizer
  // does discovery once at boot, never re-bundles mid-session, and module URLs
  // stay stable so the dev server can't serve a Content-Length that drifts
  // from the body bytes.
  optimizeDeps: {
    holdUntilCrawlEnd: true,
    // Plain ESM with a top-level await the optimizer's target refuses; the
    // browser loads it as it ships, and an excluded dep never triggers a
    // mid-session re-optimize.
    exclude: ["@novnc/novnc"],
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      // Compiled files import their memo cache from here. Nothing else names
      // it: the babel pass runs the compiler as a plain plugin, not a preset.
      ...(reactCompilerOff() ? [] : [REACT_COMPILER_RUNTIME]),
      "react-router",
      "convex/react",
      "@convex-dev/auth/react",
      "react-markdown",
      "rehype-highlight",
      "remark-gfm",
      "@tanstack/react-virtual",
      "lucide-react",
      "sonner",
      "cmdk",
      "nanoid",
      "react-resizable-panels",
      "react-rnd",
      "@radix-ui/react-dialog",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-popover",
      "@radix-ui/react-tooltip",
      "@radix-ui/react-tabs",
      "@radix-ui/react-slot",
      "@radix-ui/react-label",
      "@radix-ui/react-accordion",
      "dexie",
      // Reached only through lazy routes (doc editor, workflow graph, plan
      // detail) — without pre-bundling, first visit mid-session triggers a
      // re-optimize that 504s their stale module URLs until restart.
      "prosemirror-collab",
      "@xyflow/react",
      // The Evals area's shared views (app/evals/page.tsx), a lazy route too.
      "@platform/evals/react",
    ],
  },
  build: {
    sourcemap: true,
    target: "es2022",
    // dist/.vite/manifest.json: the web server reads the share entry's chunk
    // graph from it to emit modulepreload hints (server/share.ts).
    manifest: true,
    rolldownOptions: {
      output: {
        // Named chunks for heavy libraries, one group per chunk. Rolldown takes
        // the groups in priority order, and a group also takes every static
        // dependency of its modules that no group above it claimed. So the
        // order is the point: the runtime libraries boot needs come first, and
        // the lazy editor comes last, so it can never claim react-dom (which
        // it imports) and drag the whole editor into every boot chunk.
        codeSplitting: {
          groups: CHUNK_GROUPS.map(([name, test], i) => ({ name, test, priority: CHUNK_GROUPS.length - i })),
        },
        // Run modules in import order. Rolldown otherwise wraps a CommonJS
        // module (prismjs) to run on first require while a script-style module
        // beside it (prismjs/components/*, which reads the global Prism) runs at
        // chunk load, before its dependency: boot threw "Prism is not defined".
        strictExecutionOrder: true,
      },
    },
  },
}));
