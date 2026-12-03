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

export default defineConfig({
  server: { headers, port: 5173 },
  worker: { format: "es", plugins: () => [dolbyVisionMp4()] },
  build: { target: "es2024", chunkSizeWarningLimit: 3000, sourcemap: true },
  optimizeDeps: { exclude: ["mediabunny"] }, // pre-bundled dependencies skip plugins, and mediabunny needs one
  plugins: [dolbyVisionMp4(), { name: "media", configureServer(s: any) { s.middlewares.use(mediaMiddleware()); } }],
  test: { include: ["tests/unit/**/*.test.ts"] },
} as any);
