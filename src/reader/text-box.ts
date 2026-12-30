/**
 * The box around a text element, as the deck's `style` states it: the inverse of
 * `text/box-decoration`. Each part is read only when the writer would paint the
 * same thing again; a see-through outline, for one, has no way to be stated and
 * is left out. Mirrors PHP `Reader\TextBox`.
 */
import { BoxDecoration } from "../text/box-decoration";
import { attr, color as colorOf, dash, fillColor, number, opaque } from "./drawing";
import { EMU, fromEmu, simplest } from "./pixels";
import { el, type XmlNode } from "./xml";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** EMU, per side */
export type Insets = { left: number; right: number; top: number; bottom: number };

const DEFAULT_ADJ = 16667;

export const DEFAULT_INSETS: Insets = { left: 91440, right: 91440, top: 45720, bottom: 45720 };

const SIDES = ["left", "right", "top", "bottom"] as const;

/** @param width the box, in the units the writer will write it in */
export function boxStyle(spPr: XmlNode | undefined, bodyPr: XmlNode | undefined, width: number, height: number): Record<string, Any> {
  const style: Record<string, Any> = {};
  const geometry = attr(el(spPr, "prstGeom"), "prst");
  const insets: Insets = { ...DEFAULT_INSETS };
  // On any other outline a fill would come back as a filled rectangle.
  if (["", "rect", "roundRect"].includes(geometry)) {
    const fill = fillColor(spPr);
    if (fill !== null) style.fill = fill;
    const bar = accentBar(el(spPr, "gradFill"), width);
    if (bar !== null) {
      [style.accentBar, style.fill] = bar;
      insets[bar[0].side ?? "left"] = BoxDecoration.accentInsetEmu(bar[0]);
    }
    const radius = boxRadius(spPr, width, height);
    if (radius !== null && radius > 0) style.radius = radius;
    const line = border(el(spPr, "ln"));
    if (line !== null) style.border = line;
  }
  const padding = boxPadding(bodyPr, insets);
  if (padding !== null) style.padding = padding;

  return style;
}

/** The corner radius of a rounded rectangle in design pixels, or null for any other shape. */
export function boxRadius(spPr: XmlNode | undefined, width: number, height: number): number | null {
  const geometry = el(spPr, "prstGeom");
  if (attr(geometry, "prst") !== "roundRect") return null;
  let adj = DEFAULT_ADJ;
  for (const guide of el(geometry, "avLst")?.children ?? []) {
    const m = attr(guide, "name") === "adj" ? /^val ([0-9]{1,9})$/.exec(attr(guide, "fmla")) : null;
    if (m) adj = Math.min(50000, parseInt(m[1]!, 10));
  }

  return simplest(
    (Math.max(1, Math.min(width, height)) * adj) / 100000,
    EMU,
    4,
    (px) => BoxDecoration.roundRectAdjust(px, width, height),
    adj,
  );
}

/**
 * The text insets, where they are not what a box without any has: one number
 * when all four agree, else the sides that differ.
 */
export function boxPadding(bodyPr: XmlNode | undefined, defaults: Insets = DEFAULT_INSETS): number | Record<string, number> | null {
  return sides(
    {
      left: number(bodyPr, "lIns") ?? DEFAULT_INSETS.left,
      right: number(bodyPr, "rIns") ?? DEFAULT_INSETS.right,
      top: number(bodyPr, "tIns") ?? DEFAULT_INSETS.top,
      bottom: number(bodyPr, "bIns") ?? DEFAULT_INSETS.bottom,
    },
    defaults,
  );
}

export function sides(insets: Insets, defaults: Insets = DEFAULT_INSETS): number | Record<string, number> | null {
  const differ = SIDES.filter((side) => insets[side] !== defaults[side]);
  if (differ.length === 0) return null;
  if (SIDES.every((side) => insets[side] === insets.left)) return fromEmu(insets.left, 4);

  return Object.fromEntries(differ.map((side) => [side, fromEmu(insets[side], 4)]));
}

function border(line: XmlNode | undefined): { width: number; color: string; style?: string } | null {
  const color = opaque(el(line, "solidFill"));
  // A line that states no width is DrawingML's 9525; one of 0 is a hairline,
  // which the deck cannot ask for: a width of 0 there is no line at all.
  const width = attr(line, "w") === "" ? 9525 : number(line, "w");
  if (color === null || width === null || width === 0) return null;
  const pattern = dash(line);

  return { width: fromEmu(width, 4), color, ...(pattern !== null ? { style: pattern } : {}) };
}

/**
 * An accent bar and the colour beside it: the writer paints both as one gradient
 * whose four stops leave a hard edge, across the box from the left. Which side is
 * the bar is not stated, so it is the narrower one.
 */
function accentBar(gradient: XmlNode | undefined, width: number): [{ color: string; width?: number; side?: "right" }, string] | null {
  const across = el(gradient, "lin");
  if (!across || attr(across, "ang") !== "0" || attr(gradient, "rotWithShape") !== "0") return null;
  const stops = (el(gradient, "gsLst")?.children ?? []).map((stop) => [number(stop, "pos"), colorOf(stop)] as const);
  if (stops.length !== 4 || stops.some(([at, colour]) => at === null || colour === null)) return null;
  type Stop = [number, string];
  const [[start, left], [edge, leftEnd], [next, rightStart], [end, right]] = stops as unknown as [Stop, Stop, Stop, Stop];
  if (start !== 0 || end !== 100000 || next !== edge + 1 || left !== leftEnd || right !== rightStart || edge < 1) return null;

  const onRight = edge >= 50000;
  const share = onRight ? 100000 - next : edge;
  const bar: { color: string; width?: number; side?: "right" } = { color: onRight ? right : left };
  // Only what is beside it may be see-through; the writer's bar is solid.
  if (bar.color[0] !== "#") return null;
  if (share !== BoxDecoration.accentStop({}, width)) {
    bar.width = simplest((width * share) / 100000, EMU, 4, (px) => BoxDecoration.accentStop({ width: px }, width), share);
  }
  if (onRight) bar.side = "right";

  return [bar, onRight ? left : right];
}
