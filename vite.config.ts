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

/** Video.js writes all controls anew at every refresh and every "progress": src/controls-clock.ts paces that. Not in dev, where dependencies are bundled ahead. */
const CLOCK = JSON.stringify(path.join(import.meta.dirname, "src", "controls-clock.ts").replaceAll("\\", "/"));
const PACED: Record<string, [string, string][]> = {
  time: [['import { nextFrame } from "../../ui/utils/animation-frame.js";', `import { nextFrame, withTime } from ${CLOCK};`], ['listen(media, "progress", syncUnlessSeeking,', 'listen(media, "progress", withTime(syncUnlessSeeking),']],
  buffer: [['import { listen }', `import { withTime } from ${CLOCK}; import { listen }`], ['listen(media, "progress", sync,', 'listen(media, "progress", withTime(sync),']],
};
function controlsClock() {
  const done = new Set<string>();
  return {
    name: "videojs-controls-clock",
    enforce: "pre" as const,
    transform(code: string, id: string) {
      const name = /@videojs[\\/]core[\\/]dist[\\/].*[\\/]core[\\/]store[\\/]features[\\/](time|buffer)\.js$/.exec(id)?.[1];
      if (!name || !PACED[name].every(([from]) => code.includes(from))) return null;
      done.add(name);
      return { code: PACED[name].reduce((c, [from, to]) => c.replace(from, () => to), code), map: null };
    },
    generateBundle() { if (done.size < 2) throw new Error("@videojs/core changed: the pace of the controls (vite.config.ts, src/controls-clock.ts) no longer applies"); },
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

/** licenses.txt: the full license of every package in the player, as their terms ask of a copy given away. */
function licenses() {
  const root = path.join(import.meta.dirname, "node_modules"), inWorkers = ["mediabunny", ...fs.readdirSync(path.join(root, "@mediabunny")).map(n => "@mediabunny/" + n), "@jellyfin/libass-wasm"];
  return {
    name: "licenses",
    generateBundle(this: any, _: unknown, bundle: Record<string, any>) {
      const names = new Set(inWorkers);
      for (const c of Object.values(bundle)) for (const id of Object.keys(c.modules ?? {})) { const m = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id); if (m) names.add(m[1].replace("\\", "/")); }
      const text = [...names].sort().map(n => {
        const dir = path.join(root, n), p = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")), files = fs.readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && /^(licen[sc]e|copying|notice|copyright)/i.test(f.name)).map(f => f.name).sort();
        return `${"=".repeat(78)}\n${n} ${p.version} (${p.license})\n\n${files.map(f => fs.readFileSync(path.join(dir, f), "utf8").trim()).join("\n\n") || "The license named above; the package brings no copy of it."}\n`;
      });
      const own = (f: string) => fs.readFileSync(path.join(import.meta.dirname, f), "utf8").trim();
      this.emitFile({ type: "asset", fileName: "licenses.txt", source: [own("THIRD_PARTY_NOTICES.md"), ...text, `${"=".repeat(78)}\nLumenframe, FFmpeg and libplacebo\n\n${own("LICENSE")}`].join("\n\n").replace(/\r\n/g, "\n") + "\n" });
    },
  };
}

export default defineConfig({
  server: { headers, port: 5173 },
  worker: { format: "es", plugins: () => [dolbyVisionMp4()] },
  build: { target: "es2024", chunkSizeWarningLimit: 3000, sourcemap: true },
  optimizeDeps: { exclude: ["mediabunny"] }, // pre-bundled dependencies skip plugins, and mediabunny needs one
  plugins: [dolbyVisionMp4(), controlsClock(), libassFiles(), licenses(), { name: "media", configureServer(s: any) { s.middlewares.use(mediaMiddleware()); } }],
  test: { include: ["tests/unit/**/*.test.ts"] },
} as any);
