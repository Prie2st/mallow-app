import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The Stellar SDK expects Node's `global`; point it at globalThis in the browser.
export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  // DEPLOYMENT: another deployments/*.json to run the app on. The API reads it too.
  resolve: {
    alias: process.env.DEPLOYMENT
      ? [{ find: /^.*\/deployments\/testnet\.json$/, replacement: resolve(process.env.DEPLOYMENT) }]
      : [],
  },
  server: {
    port: 5173,
    // API_PORT: where apps/server listens (its PORT), 8787 by default.
    proxy: { "/api": `http://localhost:${process.env.API_PORT ?? 8787}` },
  },
});
