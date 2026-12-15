import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";
import { mediaMiddleware } from "./server/media.mjs";

const headers = {
  // SharedArrayBuffer (decoder threads, audio ring) needs cross-origin isolation
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

/**
 * mediabunny (1.66) refuses MP4 sample entries 'dvh1' and 'dvhe': Dolby Vision with an HEVC base layer, the same hvcC
 * inside. To every decoder here they are HEVC ('hvc1' and 'hev1'). The build fails if the code to patch has changed.
 */
const DV_ENTRY = /else if \(codecName === 'hvc1' \|\| codecName === 'hev1'\) \{(\s*)track\.info\.codec = 'hevc';\s*track\.info\.hevcType = codecName;/;
function dolbyVisionMp4() {
  return {
    name: "mediabunny-dolby-vision-mp4",
    enforce: "pre" as const,
    transform(code: string, id: string) {
      if (!/mediabunny[\\/]dist[\\/]modules[\\/]src[\\/]isobmff[\\/]isobmff-demuxer\.js$/.test(id)) return null;
      if (!DV_ENTRY.test(code)) throw new Error("mediabunny changed: the patch for Dolby Vision in MP4 (vite.config.ts) no longer applies");
      // The patch keeps every line where it was, so the existing source map still holds (map: null)
      const out = code.replace(DV_ENTRY, (_, s) => `else if (codecName === 'hvc1' || codecName === 'hev1' || codecName === 'dvh1' || codecName === 'dvhe') {${s}track.info.codec = 'hevc';${s}track.info.hevcType = codecName === 'dvh1' ? 'hvc1' : codecName === 'dvhe' ? 'hev1' : codecName;`);
      return { code: out, map: null };
    },
  };
}

/**
 * Jellyfin's libass-wasm (ASS/SSA subtitles) runs as a classic worker that finds its .wasm next to itself: its files are
 * served (dev) and copied (build) unhashed under /libass/, from the installed package.
 */
const LIBASS = path.join(import.meta.dirname, "node_modules", "@jellyfin", "libass-wasm", "dist", "js");
const LIBASS_FILES: Record<string, string> = { "subtitles-octopus-worker.js": "text/javascript", "subtitles-octopus-worker.wasm": "application/wasm", "default.woff2": "font/woff2", COPYRIGHT: "text/plain" };
function libassFiles() {
  return {
    name: "libass-wasm-files",
    configureServer(s: any) {
      s.middlewares.use((q: any, r: any, next: () => void) => {
        const f = /^\/libass\/([\w.-]+)$/.exec(String(q.url).split("?")[0])?.[1];
        if (!f || !LIBASS_FILES[f]) return next();
        r.setHeader("Content-Type", LIBASS_FILES[f]);
        fs.createReadStream(path.join(LIBASS, f)).pipe(r);
      });
    },
    generateBundle(this: any) { for (const f of Object.keys(LIBASS_FILES)) this.emitFile({ type: "asset", fileName: "libass/" + f, source: fs.readFileSync(path.join(LIBASS, f)) }); },
  };
}

export default defineConfig({
  server: { headers, port: 5173 },
  worker: { format: "es", plugins: () => [dolbyVisionMp4()] },
  build: { target: "es2024", chunkSizeWarningLimit: 3000, sourcemap: true },
  optimizeDeps: { exclude: ["mediabunny"] }, // pre-bundled dependencies skip plugins, and mediabunny needs one
  plugins: [dolbyVisionMp4(), libassFiles(), { name: "media", configureServer(s: any) { s.middlewares.use(mediaMiddleware()); } }],
  test: { include: ["tests/unit/**/*.test.ts"] },
} as any);
