import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { sharedResolve } from "./vite.shared";

/**
 * Standalone preview of a synced task's tracker fields (preview/tracker-fields.html), the real component over made-up
 * rows. Swaps the store and the feeder for the mocks under preview/mocks:
 *   bunx vite --config vite.preview-tracker-fields.config.ts
 *   open http://127.0.0.1:5198/tracker-fields.html?provider=linear   (&theme=light)
 */
const here = __dirname;
const mocked: Record<string, string> = {
  [path.resolve(here, "store/inboxStore")]: path.resolve(here, "preview/mocks/trackerStore.ts"),
  [path.resolve(here, "hooks/useSyncCollection")]: path.resolve(here, "preview/mocks/noSync.ts"),
};

function previewMocks(): Plugin {
  return {
    name: "tracker-fields-preview-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer || !source.startsWith(".")) return null;
      const abs = path.resolve(path.dirname(importer), source).replace(/\.tsx?$/, "");
      return mocked[abs] ?? null;
    },
  };
}

export default defineConfig({
  root: path.resolve(here, "preview"),
  plugins: [previewMocks(), react()],
  resolve: {
    ...sharedResolve,
    alias: {
      ...sharedResolve.alias,
      "convex/react": path.resolve(here, "preview/mocks/convexReactFull.ts"),
      "@codecast/convex/convex/_generated/api": path.resolve(here, "preview/mocks/generatedApi.ts"),
    },
  },
  optimizeDeps: { entries: ["tracker-fields.html"] },
  css: { postcss: here },
  define: { __CODECAST_BUILD__: JSON.stringify({ sha: "preview", builtAt: "", mode: "preview", promptGeneration: 0, promptMessage: "" }) },
  server: { port: 5198, strictPort: true, host: "127.0.0.1" },
});
