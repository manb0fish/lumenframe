import { BitReader, unescapeRbsp } from "./bits.ts";

/** Profiles whose SPS says how the samples are stored (the others: 4:2:0, 8 bits). */
const WITH_FORMAT = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

/** Sample format from the first SPS of an avcC: bits a sample, chroma 1 for 4:2:0 (0 none, 2 4:2:2, 3 4:4:4). null: not readable. */
export function avcFormat(d: Uint8Array): { depth: number; chroma: number } | null {
  if (d.length < 9 || !(d[5] & 31)) return null;
  const n = d[6] * 256 + d[7], sps = d.subarray(8, 8 + n);
  if (sps.length < n || (sps[0] & 31) !== 7) return null;
  try {
    const r = new BitReader(unescapeRbsp(sps.subarray(1))), profile = r.bits(8);
    r.bits(16); // constraints, level
    r.ue(); // its number
    if (!WITH_FORMAT.includes(profile)) return { depth: 8, chroma: 1 };
    const chroma = r.ue();
    if (chroma === 3) r.bit();
    return { chroma, depth: Math.max(r.ue(), r.ue()) + 8 };
  } catch { return null; } // cut short
}
