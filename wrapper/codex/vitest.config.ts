import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import "../../scripts/vitest-codex-home-guard.mjs";

// Resolve sibling workspace packages to their TS source so tests run
// against fresh code without a prior `pnpm -r build` (package.json main
// points at dist for runtime).
export default defineConfig({
  define: {
    "import.meta.resolve": "globalThis.__kaoiroTestImportMetaResolve",
  },
  resolve: {
    alias: {
      "@kaoiro/wrapper-core": fileURLToPath(
        new URL("../core/src/index.ts", import.meta.url),
      ),
      // Before the package root entry, which would otherwise take the subpath.
      "@kaoiro/agent-common/dist/upload.js": fileURLToPath(
        new URL("../agent-common/src/upload.ts", import.meta.url),
      ),
      "@kaoiro/agent-common": fileURLToPath(
        new URL("../agent-common/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: [
      "../../scripts/test/fixtures/test-isolation.mjs",
      "test/vitest.setup.ts",
    ],
    // Run the isolation module before the package setup, not in parallel.
    sequence: { setupFiles: "list" },
  },
});
