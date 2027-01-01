// The displays in the report of Windows' dxdiag: peak, black and colors as Windows gives them to every program, mpv too. Read in the page, sent nowhere.
import { isHdrScreen, parsePrimaries, type ScreenGamut, SCREEN_BLACKS, SCREEN_PEAKS, type Vec8 } from "../color/params.ts";

export interface WindowsDisplay {
  name: string;
  /** Pixels across and down. */
  size: [number, number];
  /** It was showing HDR when the report was made: without, the light in it is made up. */
  hdr: boolean;
  /** cd/m2, within what the player takes. */
  peak: number | null; black: number | null;
  colors: Vec8 | null;
}
const within = (v: number, l: readonly number[]) => Math.min(l[l.length - 1], Math.max(l[0], v));

/** Every display with a picture, or [] if the text is no such report. Its field names are English in every Windows. */
export function readDxdiag(text: string): WindowsDisplay[] {
  const from = text.search(/^-+\s*^Display Devices\s*$/m);
  if (from < 0) return [];
  const rest = text.slice(from).replace(/^-+\s*Display Devices\s*-+/, ""), part = rest.slice(0, /^-{5,}\s*$/m.exec(rest)?.index ?? rest.length);
  return part.split(/^(?=\s*Card name:)/m).slice(1).flatMap(d => {
    const get = (k: string) => new RegExp(`^\\s*${k}:\\s*(.*?)\\s*$`, "mi").exec(d)?.[1] ?? "";
    const mode = /(\d+)\s*x\s*(\d+)/.exec(get("Current Mode")), light = get("Display Luminance"), n = (k: string) => { const m = new RegExp(`${k} Luminance = (\\d+(?:[.,]\\d+)?)`, "i").exec(light); return m ? Number(m[1].replace(",", ".")) : NaN; };
    const top = n("Max"), low = n("Min");
    if (!mode) return []; // a card without a display
    const named = [get("Monitor Model"), get("Monitor Name")].find(x => x && !/^unknown$|generic pnp/i.test(x)) ?? "Display";
    return [{
      name: named, size: [Number(mode[1]), Number(mode[2])] as [number, number],
      hdr: /_HDR\b/.test(get("Active Color Mode")) || /G2084/.test(get("Display Color Space")),
      peak: top > 0 ? within(Math.round(top), SCREEN_PEAKS) : null, black: low >= 0 && top > 0 ? within(Math.round(low * 1e4) / 1e4, SCREEN_BLACKS) : null,
      colors: parsePrimaries(get("Color Primaries")),
    }];
  });
}
/** Which of them the page is on, if that can be told: the only one showing HDR of its size, in the display's pixels. */
export function thisDisplay(all: readonly WindowsDisplay[], width: number, height: number): WindowsDisplay | null {
  const can = all.filter(d => d.hdr && d.peak !== null), same = can.filter(d => Math.abs(d.size[0] - width) <= 2 && Math.abs(d.size[1] - height) <= 2);
  return same.length === 1 ? same[0] : can.length === 1 ? can[0] : null;
}
/** What the player can use of it, on a desktop with this white; the colors it had where the report has none. */
export const usable = (d: WindowsDisplay, white: number, gamut: ScreenGamut) => { const v = { white, peak: d.peak!, black: d.black ?? 0, gamut: d.colors ?? gamut }; return isHdrScreen(v) ? v : null; };
