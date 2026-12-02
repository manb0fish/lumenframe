import { defineConfig } from "vite";
import { mediaMiddleware } from "./server/media.mjs";

const headers = {
  // SharedArrayBuffer (decoder threads, audio ring) needs cross-origin isolation
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};
export default defineConfig({
  server: { headers, port: 5173 },
  worker: { format: "es" },
  build: { target: "es2024", chunkSizeWarningLimit: 3000, sourcemap: true },
  plugins: [{ name: "media", configureServer(s: any) { s.middlewares.use(mediaMiddleware()); } }],
  test: { include: ["tests/unit/**/*.test.ts"] },
} as any);
