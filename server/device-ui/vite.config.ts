import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// No shared chunks with /assets: the server may disable the dashboard.
export default defineConfig({
  plugins: [svelte()],
  base: "/device-ui/",
  publicDir: false,
  build: {
    outDir: "../priv/static/device-ui",
    emptyOutDir: true,
    // The page's img-src policy allows same-origin files, excluding data:.
    assetsInlineLimit: 0,
    rolldownOptions: { input: "device.html" },
  },
});
