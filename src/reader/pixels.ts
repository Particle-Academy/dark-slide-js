/**
 * Lengths of a file as design pixels, on the 1920 canvas the reader reports.
 * Mirrors PHP `Reader\Pixels`.
 */
import { DesignUnits } from "../helpers/design-units";
import { Emu } from "../helpers/emu";

/** One design pixel, in hundredths of a point. */
export const HUNDREDTHS = 37.5;

/** One design pixel, in EMU. */
export const EMU = 4762.5;

/** From hundredths of a point, the unit of type sizes and of the space around them. */
export function fromHundredths(value: number): number {
  return simplest(value, HUNDREDTHS, 2, (px) => Emu.hundredthsOfPoint(DesignUnits.toPt(px, {})), value);
}

/** From EMU, the unit of everything else. */
export function fromEmu(value: number, decimals = 2): number {
  return simplest(value, EMU, decimals, (px) => Emu.fromPt(DesignUnits.toPt(px, {})), value);
}

/**
 * `value` in units of `per`, as the shortest decimal the writer turns into
 * `target` again: a size of 29 comes back as 29, not as the 29.01 that the
 * rounded number in the file is nearest to. When none of up to `decimals` places
 * does, the nearest there is.
 *
 * @param writes what the writer makes of a candidate
 */
export function simplest(value: number, per: number, decimals: number, writes: (candidate: number) => number, target: number): number {
  let candidate = 0;
  for (let places = 0; places <= decimals; places++) {
    const scale = 10 ** places;
    candidate = Math.floor((Math.abs(value) * scale) / per + 0.5) / scale;
    if (value < 0) candidate = 0 - candidate;
    if (writes(candidate) === target) break;
  }
  return candidate;
}
