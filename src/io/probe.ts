// Opens a source and describes it. Used on the main thread (path selection) and in the workers (reading).
import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input, UrlSource, type InputAudioTrack, type InputVideoTrack } from "mediabunny";
import { avcFormat } from "./avc-sps.ts";
import { av1Hdr, containerHdr, type StaticHdr } from "./hdrmeta.ts";
import { colorSpaceOf, packetSpsColor } from "./hevc-sps.ts";
import { hevcSideInfo, type HevcSideInfo } from "./nal.ts";
import { configOf, Packets, type Shape, shapeOf } from "./packets.ts";

export type MediaSrc = { url: string } | { file: File };

export interface VideoInfo {
  codec: string; codecString: string; width: number; height: number; displayWidth: number; displayHeight: number; rotation: number;
  fps: number; depth: number; colorSpace: VideoColorSpaceInit; config: VideoDecoderConfig; side: HevcSideInfo;
  hdr: "sdr" | "hdr10" | "hdr10+" | "hlg" | "dolby-vision-5" | "dolby-vision";
  /** The FFmpeg module that decodes it on the software path (native/build.sh); null: the browser's software decoder does. */
  wasm: "hevc" | "h264" | null;
}
export interface AudioInfo { id: number; codec: string; codecString: string; channels: number; sampleRate: number; language: string; name: string; canDecode: boolean; config: AudioDecoderConfig | null }
export interface MediaInfo { mime: string; duration: number; video: VideoInfo | null; audio: AudioInfo[]; defaultAudio: number; size: number | null }

/** Audio codecs decoded in WebAssembly because browsers do not. Loaded on demand, by the workers that need them. */
const WASM_AUDIO: Record<string, () => Promise<void>> = {
  ac3: async () => (await import("@mediabunny/ac3")).registerAc3Decoder(),
  eac3: async () => (await import("@mediabunny/ac3")).registerAc3Decoder(),
  dts: async () => (await import("@mediabunny/dts")).registerDtsDecoder(),
  truehd: async () => (await import("@mediabunny/truehd")).registerTrueHdDecoder(),
};
export async function registerDecoder(codec: string | null) { if (codec) await WASM_AUDIO[codec]?.(); }

/**
 * Range reads of media bypass the browser's HTTP cache. A server error without cache headers could be kept there: two reads
 * of the same file that both got a 503 at once made Chrome answer the retry with an empty 200 (Content-Length 0), and the
 * file looked 0 bytes long ("unrecognizable format"). Ranges of a film gain nothing from it; mediabunny caches in memory.
 */
export const MEDIA_FETCH: RequestInit = { cache: "no-store" };
/** Server errors are retried like dropped connections. */
const retryingFetch: typeof fetch = async (u, i) => {
  for (let n = 0; ; n++) {
    const r = await fetch(u, { ...i, ...MEDIA_FETCH });
    if (r.status < 500 || n > 25) return r;
    await r.body?.cancel();
    await new Promise(q => setTimeout(q, Math.min(200 * 1.6 ** n, 4000)));
    i?.signal?.throwIfAborted();
  }
};

export function openInput(src: MediaSrc, cacheMB = 96): Input {
  const source = "file" in src
    ? new BlobSource(src.file, { maxCacheSize: cacheMB << 20 })
    : new UrlSource(src.url, {
      maxCacheSize: cacheMB << 20,
      // Missing files fail at once. Everything else is retried: connections drop in real use.
      fetchFn: retryingFetch,
      getRetryDelay: (n, e) => /40[0-9]|41[0-9]/.test(String((e as Error)?.message ?? e)) ? null : n > 40 ? null : Math.min(0.2 * 1.6 ** n, 5),
    });
  return new Input({ source, formats: ALL_FORMATS });
}

const avcOf = ({ description: d }: VideoDecoderConfig) => d ? avcFormat(ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d)) : null;
const bitDepth = (codec: string, s: string, config: VideoDecoderConfig) => {
  const p = s.split(".");
  if (codec === "hevc") {
    const d = config.description && new Uint8Array(ArrayBuffer.isView(config.description) ? config.description.buffer : config.description, ArrayBuffer.isView(config.description) ? config.description.byteOffset : 0);
    if (d && d.length > 18) return (d[17] & 7) + 8;
    return p[1]?.replace(/\D/g, "") === "2" ? 10 : 8;
  }
  if (codec === "vp9") return Number(p[3] ?? 8);
  if (codec === "av1") return Number(p[3] ?? 8);
  if (codec === "avc") return avcOf(config)?.depth ?? (["6e", "7a", "f4"].includes(p[1]?.slice(0, 2).toLowerCase()) ? 10 : 8);
  return 8;
};

/** The config with its own copy of the description: mediabunny's is a view of the block it read (a 23-byte description
 * held 0.8 to 1.1 MB), which every worker given the config would copy and keep. */
function ownDescription<T extends { description?: AllowSharedBufferSource } | null>(c: T): T {
  const d = c?.description;
  if (!d) return c;
  return { ...c, description: (ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d)).slice() };
}
/**
 * Frames a second at the start of the file, from when its first frames start: the thread count, the subtitles' steps and
 * frames without a length go by it. Not mediabunny's computePacketStats, which counts in the last frame's length: in Matroska
 * without a default duration that is the way to the next frame of its cluster, up to 0.3 s (another's clip: 21.76 for 23.98).
 */
async function frameRate(t: InputVideoTrack): Promise<number> {
  let from = Infinity, to = -Infinity, n = 0;
  for await (const { timestamp } of new EncodedPacketSink(t).packets(undefined, undefined, { metadataOnly: true })) {
    if (n >= RATE_FRAMES && timestamp > to) break; // every frame shown before this one has been read
    from = Math.min(from, timestamp); to = Math.max(to, timestamp); n++;
  }
  return n > 1 && to > from ? (n - 1) / (to - from) : 0;
}
/** 16: within 0.15 % at 1 ms time stamps. 48 read 2 s of video, 350 to 550 ms more to open three of six 4K files at 12 MB/s. */
const RATE_FRAMES = 16;
async function describeVideo(t: InputVideoTrack, shape: Shape, container: () => Promise<StaticHdr>): Promise<VideoInfo | null> {
  const codec = await t.getCodec(), config = ownDescription(await configOf(t, shape));
  if (!codec || !config) return null;
  const colorSpace = { ...(await t.getColorSpace()), ...(config.colorSpace ?? {}) } as VideoColorSpaceInit;
  const sink = new Packets(t, shape), first: Uint8Array[] = [];
  let side: HevcSideInfo = { dolbyVision: false, hdr10plus: false };
  let p = await sink.getFirstPacket();
  if (codec === "hevc" && config.description) {
    const a = config.description, d = ArrayBuffer.isView(a) ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a as ArrayBuffer);
    for (let k = 0; p && k < 4; k++) { first.push(p.data); p = await sink.getNextPacket(p); }
    const lengthSize = d.length > 21 ? (d[21] & 3) + 1 : 4;
    side = hevcSideInfo(first, lengthSize);
    // hev1 may keep its parameter sets in the key frames only, with no colors in the container either (a stream muxed as
    // it came, an hvcC without arrays): then the first SPS there says what the container leaves out
    if (!colorSpace.transfer) {
      const v = packetSpsColor(first, lengthSize), c = v ? colorSpaceOf(v) : null;
      if (c) for (const k of ["primaries", "transfer", "matrix", "fullRange"] as const) (colorSpace as Record<string, unknown>)[k] ??= c[k] ?? undefined;
    }
  }
  // Broadcast HLG calls itself SDR for old receivers and names the real curve in a message of its own (as FFmpeg reads it)
  if (side.preferredTransfer === 18) (colorSpace as Record<string, unknown>).transfer = "hlg";
  if (codec === "av1" && p) side = { ...side, ...av1Hdr(p.data) };
  // The bitstream comes first, the container fills in what it leaves out
  if ((colorSpace.transfer as string) === "pq" && (!side.mastering || !side.cll)) side = { ...(await container().catch(() => ({}))), ...side };
  const width = await t.getCodedWidth(), height = await t.getCodedHeight();
  let displayWidth = await t.getDisplayWidth(), displayHeight = await t.getDisplayHeight();
  if ((await t.getRotation()) % 180 === 0 && Math.abs(displayWidth * height / (displayHeight * width) - 1) > 0.004) { // (a quarter turn swaps them; Matroska has none)
    // Matroska's display size is that of the picture left by its PixelCrop, which nobody here applies: that of the whole frame, bars and all
    const crop = (await container().catch(() => ({}) as StaticHdr)).crop;
    if (crop && crop[0] < width && crop[1] < height) { displayWidth = Math.round(displayWidth * width / (width - crop[0])); displayHeight = Math.round(displayHeight * height / (height - crop[1])); }
  }
  const transfer = colorSpace.transfer as string | null | undefined; // TypeScript does not know pq and hlg
  const hdr = side.dolbyVision ? (transfer === "pq" || transfer === "hlg" ? "dolby-vision" : "dolby-vision-5")
    : transfer === "pq" ? (side.hdr10plus ? "hdr10+" : "hdr10") : transfer === "hlg" ? "hlg" : "sdr";
  const codecString = (await t.getCodecParameterString()) ?? config.codec;
  // 10-bit H.264 (4:2:0) has no hardware decoder, and FFmpeg here is faster than Chrome's software one
  const depth = bitDepth(codec, codecString, config), wasm = codec === "hevc" ? "hevc" : codec === "avc" && depth > 8 && avcOf(config)?.chroma === 1 ? "h264" : null;
  return {
    codec, codecString, width, height, displayWidth, displayHeight,
    rotation: await t.getRotation(), fps: await frameRate(t), depth, colorSpace, config, side, hdr, wasm,
  };
}
async function describeAudio(t: InputAudioTrack): Promise<AudioInfo> {
  const codec = await t.getCodec().catch(() => null);
  try { return {
    id: t.id, codec: codec ?? "unknown", codecString: (await t.getCodecParameterString()) ?? "", channels: await t.getNumberOfChannels(), sampleRate: await t.getSampleRate(),
    language: await t.getLanguageCode(), name: (await t.getName()) ?? "", canDecode: codec ? codec in WASM_AUDIO || await t.canDecode() : false, config: codec ? ownDescription(await t.getDecoderConfig()) : null,
  }; } catch { // a track whose configuration cannot be read is listed, not played: the video and the others are fine
    return { id: t.id, codec: codec ?? "unknown", codecString: "", channels: 0, sampleRate: 0, language: "und", name: "", canDecode: false, config: null };
  }
}

export async function probe(src: MediaSrc): Promise<MediaInfo> {
  const input = openInput(src, 24);
  try {
    const v = await input.getPrimaryVideoTrack(), audioTracks = await input.getAudioTracks(), primary = await input.getPrimaryAudioTrack();
    const tracks = [v, ...audioTracks].filter(t => t !== null);
    const shape = await shapeOf(input), duration = (await input.getDurationFromMetadata(tracks)) ?? (await input.computeDuration(tracks)) - shape.origin;
    const audio = await Promise.all(audioTracks.map(describeAudio));
    const usable = audio.find(a => a.id === primary?.id && a.canDecode) ?? audio.find(a => a.canDecode);
    const mime = await input.getMimeType().catch(async () => (await input.getFormat()).mimeType); // it needs every track's configuration: without one, the container alone
    return { mime, duration, video: v ? await describeVideo(v, shape, () => containerHdr(src, mime)) : null, audio, defaultAudio: usable?.id ?? -1, size: "file" in src ? src.file.size : null };
  } finally {
    input.dispose();
  }
}
