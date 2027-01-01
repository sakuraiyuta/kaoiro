import "../../scripts/vitest-codex-home-guard.mjs";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [svelte()],
  resolve: { conditions: ["browser"] },
  test: {
    environment: "jsdom",
    setupFiles: ["test/isolation.setup.ts", "test/locale.setup.ts"],
    sequence: { setupFiles: "list" },
  },
});
