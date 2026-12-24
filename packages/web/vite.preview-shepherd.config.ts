import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { sharedResolve } from "./vite.shared";

/**
 * Standalone preview of a task's Shepherd line over made-up rows (preview/shepherd.html): the real component and the
 * real store, with the feeder and the session pill swapped for the mocks under preview/mocks, so every state renders
 * without a backend:
 *
 *   bunx vite --config vite.preview-shepherd.config.ts
 *   open http://127.0.0.1:5198/shepherd.html        (?theme=light)
 */

const here = __dirname;
const mocked: Record<string, string> = {
  [path.resolve(here, "hooks/useSyncTaskShepherd.ts")]: path.resolve(here, "preview/mocks/useSyncTaskShepherd.ts"),
  [path.resolve(here, "components/EntityIdPill.tsx")]: path.resolve(here, "preview/mocks/EntityIdPill.tsx"),
};

function previewMocks(): Plugin {
  return {
    name: "shepherd-preview-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer || !source.startsWith(".")) return null;
      const abs = path.resolve(path.dirname(importer), source);
      for (const ext of ["", ".ts", ".tsx"]) {
        const mock = mocked[abs + ext];
        if (mock) return mock;
      }
      return null;
    },
  };
}

export default defineConfig({
  root: path.resolve(here, "preview"),
  plugins: [previewMocks(), react()],
  resolve: {
    ...sharedResolve,
    alias: sharedResolve.alias,
  },
  css: { postcss: here },
  define: { __CODECAST_BUILD__: JSON.stringify({ sha: "preview", builtAt: "", mode: "preview", promptGeneration: 0, promptMessage: "" }) },
  server: { port: 5198, strictPort: true, host: "127.0.0.1" },
});
