import { Emu } from "../helpers/emu";
import { el, type XmlNode } from "./xml";

/** The attributes that hold a length and are read as one, by element. */
const LENGTHS = new Map<string, string[]>([
  ["rPr", ["sz", "spc"]],
  ["endParaRPr", ["sz", "spc"]],
  ["spcPts", ["val"]],
  ["ln", ["w"]],
  ["lnL", ["w"]],
  ["lnR", ["w"]],
  ["lnT", ["w"]],
  ["lnB", ["w"]],
  ["bodyPr", ["lIns", "rIns", "tIns", "bIns"]],
  ["tcPr", ["marL", "marR", "marT", "marB"]],
  ["tr", ["h"]],
]);

/** What DrawingML means by a length that is not there. */
const UNSTATED: Readonly<Record<string, string>> = {
  w: "9525",
  lIns: "91440",
  rIns: "91440",
  tIns: "45720",
  bIns: "45720",
  marL: "91440",
  marR: "91440",
  marT: "45720",
  marB: "45720",
};

/**
 * Rewrite the lengths under `node`, of a slide `width` EMU wide, in proportion to
 * a slide 10 inches wide.
 *
 * A deck states every length on a canvas 1920 wide, whatever the slide it came
 * from, and the writer's slide is always 10 inches wide. So 18pt on PowerPoint's
 * 13.33 inch slide is 13.5pt here: the same share of the slide. Places and sizes
 * of elements need none of this, because they are read as shares. Mirrors PHP
 * `Reader\SlideScale`.
 */
export function scaleLengths(node: XmlNode, width: number): void {
  if (width === Emu.DEFAULT_SLIDE_WIDTH) return;
  for (const child of node.children) {
    // A cell that says nothing about itself still has insets.
    if (child.name === "tc" && !el(child, "tcPr")) child.children.push({ name: "tcPr", attrs: {}, children: [], text: "" });
    for (const name of LENGTHS.get(child.name) ?? []) {
      const value = child.attrs[name] ?? UNSTATED[name] ?? "";
      if (/^-?[0-9]{1,9}$/.test(value)) child.attrs[name] = String(scaled(parseInt(value, 10), width));
    }
    scaleLengths(child, width);
  }
}

/** At most nine digits, like any number the reader takes. */
function scaled(value: number, width: number): number {
  const size = Math.min(999999999, Math.floor((Math.abs(value) * Emu.DEFAULT_SLIDE_WIDTH) / width + 0.5));
  // `|| 0` turns -0 into a plain 0, the only zero the other engines have.
  return (value < 0 ? -size : size) || 0;
}
