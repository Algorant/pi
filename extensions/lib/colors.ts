import type { Theme } from "@earendil-works/pi-coding-agent";

export type Rgb = [number, number, number];

/** Verdigris palette colors used by the chat's strong You frame and Decision box. */
export const OCHRE: Rgb = [230, 191, 134]; // #e6bf86
export const DEEP_COPPER: Rgb = [185, 128, 95]; // #b9805f
const COPPER_EDGE_FALLBACK: Rgb = [112, 85, 69]; // #705545: copper mixed 50% over #272a2b

export function rgbOf(ansi: string): Rgb | undefined {
  const match = /\x1b\[[34]8;2;(\d+);(\d+);(\d+)m/.exec(ansi);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function blendOver(color: Rgb, bg: Rgb, amount: number): Rgb {
  return color.map((c, i) => Math.round(bg[i] + (c - bg[i]) * amount)) as Rgb;
}

export function fgRgb(color: Rgb, text: string): string {
  return `\x1b[38;2;${color.join(";")}m${text}\x1b[39m`;
}

export function fgOchre(text: string): string {
  return fgRgb(OCHRE, text);
}

export function fgCopper(text: string): string {
  return fgRgb(DEEP_COPPER, text);
}

/** Decision box frame: deep copper mixed half and half into Pi's selectedBg. */
export function copperEdge(theme: Theme): (text: string) => string {
  const bg = rgbOf(theme.getBgAnsi("selectedBg"));
  const blended = bg ? blendOver(DEEP_COPPER, bg, 0.5) : COPPER_EDGE_FALLBACK;
  return (text) => fgRgb(blended, text);
}
