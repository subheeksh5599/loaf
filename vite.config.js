import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const target = process.env.BACKEND_URL ?? "http://127.0.0.1:8787";
const proxy = { "/api": { target, changeOrigin: true, rewrite: (p) => p.replace(/^\/api/, "") } };

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true, chunkSizeWarningLimit: 3000 },
  server: { port: 3000, proxy },
  preview: { port: 3000, proxy },
});
