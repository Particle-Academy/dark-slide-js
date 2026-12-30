/** The few DrawingML questions every part of the reader asks. Mirrors PHP `Reader\Drawing`. */
import { at, el, type XmlNode } from "./xml";

/** The dash names DrawingML has, without `solid`, which is what no dash means. */
const DASHES = ["dot", "dash", "lgDash", "dashDot", "lgDashDot", "lgDashDotDot", "sysDash", "sysDot", "sysDashDot", "sysDashDotDot"];

/** An attribute, or "" when it is not there. */
export function attr(node: XmlNode | undefined, name: string): string {
  return at(node, name) ?? "";
}

/** A whole number of at most nine digits, or null for anything else. */
export function number(node: XmlNode | undefined, name: string, signed = false): number | null {
  const value = attr(node, name);
  // `|| 0` turns "-0" into a plain 0, the only zero the other engines have.
  return (signed ? /^-?[0-9]{1,9}$/ : /^[0-9]{1,9}$/).test(value) ? parseInt(value, 10) || 0 : null;
}

/**
 * A `<a:solidFill>` as the deck writes colours: `#RRGGBB`, or `rgba(r,g,b,a)`
 * when it carries an alpha below opaque. The alpha is formatted from the integer
 * (thousandths of a percent), never through a float, so the three engines print
 * the same digits.
 */
export function color(solidFill: XmlNode | undefined): string | null {
  const clr = el(solidFill, "srgbClr");
  if (!clr) return null;
  const hex = attr(clr, "val").toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(hex)) return null;
  const alphaAttr = attr(el(clr, "alpha"), "val");
  const alpha = /^[0-9]+$/.test(alphaAttr) ? parseInt(alphaAttr, 10) : 100000;
  if (alpha >= 100000) return "#" + hex;
  const fraction = String(alpha).padStart(5, "0").replace(/0+$/, "");
  return (
    "rgba(" +
    parseInt(hex.slice(0, 2), 16) + "," +
    parseInt(hex.slice(2, 4), 16) + "," +
    parseInt(hex.slice(4, 6), 16) + "," +
    (fraction === "" ? "0" : "0." + fraction) +
    ")"
  );
}

/**
 * What a shape, a text box or a table cell is filled with, as one colour: a
 * gradient is its first stop and a pattern its foreground, because the deck has
 * no other fill for them. Null when there is none, or none that can be read: a
 * picture, or a colour that cannot be worked out.
 */
export function fillColor(properties: XmlNode | undefined): string | null {
  return color(el(properties, "solidFill") ?? el(el(el(properties, "gradFill"), "gsLst"), "gs") ?? el(el(properties, "pattFill"), "fgClr"));
}

/** The colour, only when it is opaque: for the places that cannot hold a see-through one. */
export function opaque(solidFill: XmlNode | undefined): string | null {
  const value = color(solidFill);
  return value !== null && value[0] === "#" ? value : null;
}

/**
 * A line's dash: `dashed` and `dotted` for the two PowerPoint calls `dash` and
 * `sysDot`, else its own name. Null for a solid line or a name DrawingML does not
 * have.
 */
export function dash(line: XmlNode | undefined): string | null {
  const name = attr(el(line, "prstDash"), "val");
  if (name === "dash") return "dashed";
  if (name === "sysDot") return "dotted";
  return DASHES.includes(name) ? name : null;
}
