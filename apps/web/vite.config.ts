import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/local": {
        target: "ws://127.0.0.1:4173",
        ws: true,
      },
      "/api": {
        target: "http://127.0.0.1:4173",
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
