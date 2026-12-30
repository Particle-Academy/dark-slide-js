import { attr } from "./drawing";
import { el, type XmlNode } from "./xml";

type Rgb = [number, number, number];

/**
 * Colours a file names rather than states, made plain: `accent1` through the
 * slide's colour map and its theme, a system colour by the value the file gives
 * for it, and any of them (or a stated colour) made lighter, darker or
 * see-through on the spot.
 *
 * They are put into the parsed part as the plain `srgbClr` the rest of the reader
 * knows. One that cannot be worked out stays as it was: a name the theme has not,
 * a change other than the ones below, or a placeholder (`phClr`) for the colour of
 * whatever refers to it. Mirrors PHP `Reader\ThemeColors`.
 */
export class ThemeColors {
  /** The theme's colours, RRGGBB by slot name. */
  private readonly slots = new Map<string, string>();

  /** @param theme a theme part, or null when there is none to read */
  constructor(theme: XmlNode | null) {
    for (const slot of el(el(theme ?? undefined, "themeElements"), "clrScheme")?.children ?? []) {
      const hex = slot.children.length > 0 ? stated(slot.children[0]!) : null;
      if (hex !== null) this.slots.set(slot.name, hex);
    }
  }

  /** Make every colour under `node` plain. `map` is what each colour name stands for: {@link colorMap}. */
  resolve(node: XmlNode, map: ReadonlyMap<string, string>): void {
    for (const child of node.children) {
      if (["schemeClr", "sysClr", "srgbClr"].includes(child.name)) {
        const hex = this.plain(child, map);
        if (hex === null) continue;
        child.name = "srgbClr";
        child.attrs = { val: hex };
        child.children = child.children.filter((c) => c.name === "alpha");
      } else {
        this.resolve(child, map);
      }
    }
  }

  private plain(node: XmlNode, map: ReadonlyMap<string, string>): string | null {
    const name = attr(node, "val");
    const hex =
      node.name === "schemeClr"
        ? (this.slots.get(["dk1", "lt1", "dk2", "lt2"].includes(name) ? name : (map.get(name) ?? "")) ?? null)
        : stated(node);
    if (hex === null) return null;
    let rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb;
    for (const change of node.children) {
      if (change.name === "alpha") continue;
      const value = attr(change, "val");
      if (!/^-?[0-9]{1,9}$/.test(value)) return null;
      const by = parseInt(value, 10) / 100000;
      if (change.name === "lumMod") rgb = lighter(rgb, by, 0);
      else if (change.name === "lumOff") rgb = lighter(rgb, 1, by);
      // Mixed with white or with black, as light is: not by the numbers.
      else if (change.name === "tint") rgb = rgb.map((c) => toScreen(toLight(c) * by + 1 - by)) as Rgb;
      else if (change.name === "shade") rgb = rgb.map((c) => toScreen(toLight(c) * by)) as Rgb;
      else return null;
    }
    return rgb
      .map((c) =>
        Math.floor(clamped(c) * 255 + 0.5)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
      .toUpperCase();
  }
}

/** What each colour name stands for, from a `clrMap` or an override of it. */
export function colorMap(node: XmlNode | undefined): Map<string, string> {
  return new Map(Object.entries(node?.attrs ?? {}));
}

function stated(node: XmlNode): string | null {
  const hex = (node.name === "srgbClr" ? attr(node, "val") : node.name === "sysClr" ? attr(node, "lastClr") : "").toUpperCase();
  return /^[0-9A-F]{6}$/.test(hex) ? hex : null;
}

const clamped = (c: number): number => Math.max(0, Math.min(1, c));

/**
 * The colour with its lightness (the L of HSL) times `times` plus `plus`, and its
 * hue and saturation kept.
 */
function lighter(rgb: Rgb, times: number, plus: number): Rgb {
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  const range = max - min;
  const light = (max + min) / 2;
  const target = clamped(light * times + plus);
  const room = 1 - Math.abs(2 * light - 1);
  if (range <= 0 || room <= 0) return [target, target, target];
  const saturation = range / room;
  const spread = saturation * (1 - Math.abs(2 * target - 1));

  // Each channel keeps its place between the least and the most.
  return rgb.map((c) => target + ((c - min) / range - 0.5) * spread) as Rgb;
}

const toLight = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

function toScreen(value: number): number {
  const c = clamped(value);
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
}
