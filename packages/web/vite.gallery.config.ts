import { defineConfig, transformWithOxc, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import path from "path";
import { sharedCss, sharedResolve } from "./vite.shared";
import { designTokensPlugin } from "./plugins/designTokens";
import { colorThemeBootPlugin } from "./plugins/colorThemeBoot";
import { reactCompilerBabelPluginOptions } from "./plugins/reactCompiler";

/**
 * The code-change gallery (preview/changes): the real app over invented data, built as a static page that needs no
 * server and no account. Built, checked and published by scripts/change-gallery.sh; nothing in the app imports it.
 *
 * Nothing of this machine goes in: the env folder is an empty one, the backend's address is one that cannot resolve, and
 * there are no source maps.
 */
const here = __dirname;
const root = path.resolve(here, "preview/changes");

/** The app's pages the gallery opens. Any other route draws a line saying so, which keeps the build small. */
const PAGES = ["changes", "changes/[id]", "share/change/[token]", "conversation/[id]", "inbox", "deploys", "tasks", "tasks/[id]", "workflows/runs/[id]", "decisions", "decisions/[id]"];

function onlyThesePages(): Plugin {
  const app = path.resolve(here, "app") + path.sep;
  return {
    name: "gallery-pages",
    enforce: "pre",
    load(id) {
      if (!id.startsWith(app) || !/\/page\.tsx$|\(marketing\)\/.*Page\.tsx$/.test(id) || PAGES.includes(path.relative(app, path.dirname(id)))) return null;
      return `export default function Absent() { return <p style={{ padding: 24 }}>This screen is not part of the sample.</p>; }`;
    },
  };
}

/** Languages the samples' code is written in. Every other grammar is left out, with two libraries only a call or a diagram loads. */
const GRAMMARS = /^(?:typescript|tsx|javascript|jsx|go|markdown|json|bash|shellscript|css|html|diff)\.mjs$/;
const LEFT_OUT = /\/node_modules\/(?:@livekit\/krisp-noise-filter|mermaid)\//;

function withoutWhatNoSampleUses(): Plugin {
  return {
    name: "gallery-left-out",
    enforce: "pre",
    load(id) {
      const grammar = /\/node_modules\/@shikijs\/langs\/dist\/([^/]+)$/.exec(id)?.[1];
      if (grammar && !GRAMMARS.test(grammar)) return "export default [];";
      if (/\/node_modules\/@shikijs\/themes\/dist\/(?!github)/.test(id)) return "export default {};";
      return LEFT_OUT.test(id) ? "export default {};" : null;
    },
  };
}

/** Turns the docs shots mode on in this build: the flag is off in any other (lib/docsShots/flag.ts). */
function sampleWorldOn(): Plugin {
  return {
    name: "gallery-world",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("/lib/docsShots/flag.ts")) return null;
      if (!code.includes("import.meta.env.DEV && ")) this.error("lib/docsShots/flag.ts no longer reads import.meta.env.DEV");
      return { code: code.replace("import.meta.env.DEV && ", ""), map: null };
    },
  };
}

/** A few of the app's own placeholders name people who work on it; a page of invented people names none. */
function noRealNames(): Plugin {
  const NAMES: Record<string, string> = { Ashot: "Alex", Samvit: "Jordan", samvit: "jordan" };
  return {
    name: "gallery-no-real-names",
    renderChunk: (code) => ({ code: code.replace(/\b(?:Ashot|Samvit|samvit)\b/g, (n) => NAMES[n]!), map: null }),
  };
}

/** The page has no address of its own to change, so the app's code reads the sample's (preview/changes/realm.ts). */
const ADDRESS = { "window.location": "__sampleLocation", "window.history": "__sampleHistory", location: "__sampleLocation", history: "__sampleHistory" };

/** The same under a dev server, whose `define` would be set on the real window instead: it throws, or navigates. */
function addressWhileServing(): Plugin {
  return {
    name: "gallery-address",
    apply: "serve",
    enforce: "post",
    transform(code, id) {
      if (!/\.[jt]sx?(?:\?|$)/.test(id) || id.includes("/node_modules/") || !/\b(?:location|history)\b/.test(code)) return null;
      return transformWithOxc(code, id, { lang: "js", define: ADDRESS, sourcemap: false });
    },
  };
}

export default defineConfig(({ command }) => ({
  root,
  base: "./",
  publicDir: false,
  envDir: path.resolve(root, "no-env"),
  plugins: [onlyThesePages(), withoutWhatNoSampleUses(), sampleWorldOn(), noRealNames(), addressWhileServing(), babel(reactCompilerBabelPluginOptions()), react(), designTokensPlugin(), colorThemeBootPlugin()],
  resolve: sharedResolve,
  css: { postcss: path.resolve(here, sharedCss.postcss, "..") },
  define: {
    __CODECAST_BUILD__: JSON.stringify({ sha: "sample", builtAt: "", mode: "sample", promptGeneration: 0, promptMessage: "" }),
    "import.meta.env.VITE_CONVEX_URL": JSON.stringify("https://sample.invalid"),
    "import.meta.env.VITE_DOCS_SHOTS": JSON.stringify("1"),
    ...(command === "build" ? ADDRESS : {}),
  },
  server: { hmr: false },
  build: {
    outDir: path.resolve(here, "dist-gallery"),
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    assetsInlineLimit: 0,
    rolldownOptions: { input: [path.resolve(root, "index.html"), path.resolve(root, "app.html")], output: { strictExecutionOrder: true } },
  },
}));
