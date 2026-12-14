import { defineConfig } from "vite";

// In development the backend runs on :8000 (uvicorn); Vite proxies API, WebSocket and stream calls.
export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:8000", changeOrigin: false },
      "/ws": { target: "ws://127.0.0.1:8000", ws: true },
    },
  },
  // The video worker is an ES module (it loads the audio decoders on demand).
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    target: "es2022",
  },
});
