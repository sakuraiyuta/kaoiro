import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// No shared chunks with /assets: the server may disable the dashboard.
export default defineConfig({
  plugins: [svelte()],
  base: "/device-ui/",
  publicDir: false,
  build: {
    outDir: "../server/priv/static/device-ui",
    emptyOutDir: true,
    rolldownOptions: { input: "device.html" },
  },
});
