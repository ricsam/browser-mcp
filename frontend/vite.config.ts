import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    proxy: {
      "/api": { target: "http://localhost:3000", changeOrigin: false },
      "/b/": { target: "http://localhost:3000", changeOrigin: false },
      "/ws": { target: "ws://localhost:3000", ws: true, changeOrigin: false },
    },
  },
});
