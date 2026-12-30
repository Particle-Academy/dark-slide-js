/**
 * Where a member of a group sits on the SLIDE. Mirrors PHP `Reader\GroupPlacement`.
 *
 * A group states its own box (off, ext) and the coordinate space its members are
 * written in (chOff, chExt), so a member's numbers mean nothing until every group
 * around it has been applied. The deck has no groups: what comes back is the
 * member, placed where the slide shows it.
 *
 * One case is approximate: a member turned by a quarter inside a group that is
 * stretched unevenly. PowerPoint stretches it along the slide's axes; here its
 * own width and height take the stretch.
 */

export interface Box {
  x: number;
  y: number;
  cx: number;
  cy: number;
  /** 60000ths of a degree, clockwise. */
  rot: number;
}

export interface GroupSpace extends Box {
  chX: number;
  chY: number;
  chCx: number;
  chCy: number;
  flipH: boolean;
  flipV: boolean;
}

/** The furthest a coordinate may be from the origin (DrawingML's own bound). */
const MAX_EMU = 27273042316900;

/** `groups` outermost first. */
export function placeInGroups(box: Box, groups: readonly GroupSpace[]): Box {
  let placed = box;
  for (let i = groups.length - 1; i >= 0; i--) placed = within(placed, groups[i]!);
  return { x: emu(placed.x), y: emu(placed.y), cx: emu(placed.cx), cy: emu(placed.cy), rot: placed.rot };
}

function within(box: Box, group: GroupSpace): Box {
  const scaleX = group.chCx > 0 ? group.cx / group.chCx : 1;
  const scaleY = group.chCy > 0 ? group.cy / group.chCy : 1;
  const cx = box.cx * scaleX;
  const cy = box.cy * scaleY;
  // The member's middle, measured from the group's middle: mirroring and turning
  // a group both happen around that point.
  let dx = (box.x - group.chX) * scaleX + cx / 2 - group.cx / 2;
  let dy = (box.y - group.chY) * scaleY + cy / 2 - group.cy / 2;
  let rot = box.rot;
  if (group.flipH) {
    dx = -dx;
    rot = -rot;
  }
  if (group.flipV) {
    dy = -dy;
    rot = -rot;
  }
  const [cos, sin] = turn(group.rot);
  return {
    x: group.x + group.cx / 2 + dx * cos - dy * sin - cx / 2,
    y: group.y + group.cy / 2 + dx * sin + dy * cos - cy / 2,
    cx,
    cy,
    rot: (rot + group.rot) % 21600000,
  };
}

/**
 * Cosine and sine of an angle in 60000ths of a degree. Quarter turns are stated
 * rather than computed, so no engine's `cos(90)` leaves a residue.
 */
function turn(rot: number): [number, number] {
  switch (((rot % 21600000) + 21600000) % 21600000) {
    case 0:
      return [1, 0];
    case 5400000:
      return [0, 1];
    case 10800000:
      return [-1, 0];
    case 16200000:
      return [0, -1];
    default: {
      const radians = ((rot / 60000) * Math.PI) / 180;
      return [Math.cos(radians), Math.sin(radians)];
    }
  }
}

/** PHP `round()`: half away from zero, which `Math.round` is not below zero. */
function emu(v: number): number {
  const rounded = v < 0 ? -Math.round(-v) : Math.round(v);
  return Math.max(-MAX_EMU, Math.min(MAX_EMU, rounded)) || 0;
}
