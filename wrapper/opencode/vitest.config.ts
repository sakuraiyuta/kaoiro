import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["../../scripts/test/fixtures/test-isolation.mjs"],
  },
});
