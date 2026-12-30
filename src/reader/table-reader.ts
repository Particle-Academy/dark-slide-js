/**
 * A table, read as the cell model that writes it (`table/table-resolver`): what
 * the body cells share becomes the table's `style`, the header row's look becomes
 * `style.header`, the band on every second body row becomes `style.stripe`, and a
 * cell carries only what it does differently. Mirrors PHP `Reader\TableReader`
 * step for step.
 *
 * Text colour and size, and the fill of the band, are always stated. The rest
 * (insets, borders, vertical alignment, row heights, underline, letter spacing,
 * capitals) is stated only where it is not what the writer does by itself, so a
 * plain table stays as short as it was written.
 */
import { attr, color, number, opaque } from "./drawing";
import { fromEmu, fromHundredths } from "./pixels";
import { DEFAULT_INSETS, sides as differingSides, type Insets } from "./text-box";
import { readAlign } from "./text-body";
import { deepText, el, els, type XmlNode } from "./xml";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** false: no line; null: the file does not say */
type Side = { width: number; color: string; style?: string } | false | null;
type SideName = "left" | "right" | "top" | "bottom";
type Lines = Record<SideName, { outer: Side; inner: Side }>;

interface Cell {
  text: string;
  covered: boolean;
  colSpan: number;
  rowSpan: number;
  fill: string | null;
  color: string | null;
  bold: boolean;
  italic: boolean;
  fontSize: number | null;
  fontFamily: string | null;
  align: string | null;
  anchor: string;
  /** null, here and below, when there are no words to carry it */
  underline: boolean | null;
  letterSpacing: number | null;
  caps: string | null;
  insets: Insets;
  borders: Record<SideName, Side>;
}

const SIDES: SideName[] = ["left", "right", "top", "bottom"];
const LINE_NAMES = { left: "lnL", right: "lnR", top: "lnT", bottom: "lnB" } as const;

/** What the writer draws when nothing is said: 0.75pt. */
const DEFAULT_BORDER: Side = { width: 2, color: "#D9DEE4" };

/** Row heights the writer uses when nothing is said: 40pt and 30pt. */
const HEADER_HEIGHT = 508000;
const BODY_HEIGHT = 381000;

/** Cell properties that are stated only when they differ from these. */
const DEFAULTS = { underline: false, letterSpacing: 0, caps: "none", anchor: "middle" } as const;
type Shared = { underline: boolean; letterSpacing: number; caps: string; anchor: string };

export function readTable(tbl: XmlNode): { columns: Any[]; rows: Any[]; style: Record<string, Any> } | null {
  const trs = els(tbl, "tr");
  if (trs.length === 0) return null;
  const grid = trs.map((tr) => els(tr, "tc").map(readCell));
  const heights = trs.map((tr) => number(tr, "h"));

  // Whether row 0 is a header is DECLARED, not assumed. `a:tblPr/@firstRow` is
  // the only thing that says so, and header-less tables are ordinary now — every
  // metadataGrid and kpiBand is one. Assuming a header promoted a row of DATA to
  // column labels and dropped it from the rows, silently losing content on the
  // way back in.
  const hasHeader = attr(el(tbl, "tblPr"), "firstRow") === "1";
  const body = hasHeader ? grid.slice(1) : grid;
  const heads = hasHeader ? grid[0]! : [];

  // Column widths come from the grid, as fractions of the table, so a table
  // written with unequal columns reads back with them.
  const widths = els(el(tbl, "tblGrid"), "gridCol").map((c) => parseInt(attr(c, "w"), 10) || 0);
  const total = widths.reduce((a, b) => a + b, 0);
  const columnCount = Math.max(grid[0]!.length, widths.length);

  const cells = body.flat();
  const live = cells.filter((c) => !c.covered);
  const textColor = modal(cells.map((c) => c.color));
  const size = modal(cells.map((c) => c.fontSize));
  const stripe = modal(body.filter((_, r) => r % 2 === 1).flatMap((row) => row.map((c) => c.fill)));

  const style: Record<string, Any> = { stripe: stripe === null ? false : { fill: stripe } };
  if (textColor !== null) style.color = textColor;
  if (size !== null) style.fontSize = size;

  // What the table says for every cell, the header's included.
  const shared: Shared = {
    underline: modal(live.map((c) => c.underline)) ?? DEFAULTS.underline,
    letterSpacing: modal(live.map((c) => c.letterSpacing)) ?? DEFAULTS.letterSpacing,
    caps: modal(live.map((c) => c.caps)) ?? DEFAULTS.caps,
    anchor: modal(live.map((c) => c.anchor)) ?? DEFAULTS.anchor,
  };
  const keys = Object.keys(shared) as (keyof Shared)[];
  for (const key of keys) {
    if (shared[key] !== DEFAULTS[key]) style[key] = shared[key];
  }
  const insets = modal(live.map((c) => c.insets)) ?? DEFAULT_INSETS;
  if (!same(insets, DEFAULT_INSETS)) style.padding = differingSides(insets);
  const plain = { outer: DEFAULT_BORDER, inner: DEFAULT_BORDER };
  const plainLines: Lines = { left: plain, right: plain, top: plain, bottom: plain };
  let lines = tableLines(body, columnCount, !hasHeader, true);
  const spec = lines === null || agrees(lines, plainLines) ? null : borderSpec(lines);
  if (lines !== null && spec !== null) style.borders = spec;
  else lines = plainLines;
  const height = modal(heights.slice(hasHeader ? 1 : 0)) ?? BODY_HEIGHT;
  if (height !== BODY_HEIGHT) style.body = { height: fromEmu(height, 4) };

  // The first cell with words speaks for the row; an empty one has no look.
  const head = heads.find((c) => c.text !== "") ?? heads[0];
  if (head) {
    const header: Record<string, Any> = { fill: head.fill ?? "none", bold: head.bold };
    if (head.color !== null) header.color = head.color;
    if (head.fontSize !== null && head.fontSize !== size) header.fontSize = head.fontSize;
    if (head.italic) header.italic = true;
    if (head.fontFamily !== null) header.fontFamily = head.fontFamily;
    for (const key of keys) {
      if (head[key] !== null && head[key] !== shared[key]) header[key] = head[key];
    }
    if (!same(head.insets, insets)) header.padding = ownInsets(head.insets);
    const headLines = tableLines([heads], columnCount, true, body.length === 0);
    if (headLines !== null && !agrees(headLines, lines)) {
      const own = borderSpec(headLines);
      if (own !== null) header.borders = own;
    }
    const tall = heights[0]!;
    if (tall !== null && tall !== HEADER_HEIGHT) header.height = fromEmu(tall, 4);
    style.header = header;
  } else {
    style.header = false;
  }

  // Only a column can align one header cell and not the next, and its cells then
  // follow it unless they say otherwise.
  const columns: Any[] = [];
  for (let i = 0; i < columnCount; i++) {
    const cell = heads[i];
    const column: Any = { key: "col" + (i + 1), label: cell?.text ?? "" };
    if (total > 0 && widths[i] !== undefined) column.width = widths[i]! / total;
    if (cell && cell.align !== null) column.align = cell.align;
    if (cell && head && cell.anchor !== head.anchor) column.anchor = cell.anchor;
    columns.push(column);
  }

  const rows = body.map((row, r) => {
    const band = r % 2 === 1 ? stripe : null;
    const data: Record<string, Any> = {};
    columns.forEach((column, i) => {
      const cell = row[i];
      if (!cell) return;
      if (cell.covered) {
        data[column.key] = "";
        return;
      }
      const own: Record<string, Any> = {};
      // A cell with no fill on a banded row has to say so.
      if (cell.fill !== band) own.fill = cell.fill ?? "none";
      if (cell.color !== null && cell.color !== textColor) own.color = cell.color;
      if (cell.bold) own.bold = true;
      if (cell.italic) own.italic = true;
      if (cell.fontSize !== null && cell.fontSize !== size) own.fontSize = cell.fontSize;
      if (cell.align !== null || column.align !== undefined) own.align = cell.align ?? "left";
      if (cell.fontFamily !== null) own.fontFamily = cell.fontFamily;
      const expected: Shared = { ...shared, anchor: column.anchor ?? shared.anchor };
      for (const key of keys) {
        if (cell[key] !== null && cell[key] !== expected[key]) own[key] = cell[key];
      }
      if (!same(cell.insets, insets)) own.padding = ownInsets(cell.insets);
      const borders = ownBorders(cell.borders, lines!, {
        left: i === 0,
        right: i === columnCount - 1,
        top: !hasHeader && r === 0,
        bottom: r === body.length - 1,
      });
      if (borders !== null) own.borders = borders;
      // A span reaches no further than the table does.
      const colSpan = Math.min(cell.colSpan, columnCount - i);
      if (colSpan > 1) own.colSpan = colSpan;
      const rowSpan = Math.min(cell.rowSpan, body.length - r);
      if (rowSpan > 1) own.rowSpan = rowSpan;
      data[column.key] = Object.keys(own).length === 0 ? cell.text : { text: cell.text, ...own };
    });
    const tall = heights[r + (hasHeader ? 1 : 0)]!;
    if (tall !== null && tall !== height) data.height = fromEmu(tall, 4);
    return data;
  });

  return { columns, rows, style };
}

/** One cell's words and look. A border is null when the file does not state it. */
function readCell(tc: XmlNode): Cell {
  let text = "";
  let rPr: XmlNode | undefined;
  let end: XmlNode | undefined;
  let algn: string | undefined;
  for (const p of els(el(tc, "txBody"), "p")) {
    algn ??= attr(el(p, "pPr"), "algn");
    for (const child of p.children) {
      if (child.name === "r" || child.name === "fld") {
        const t = el(child, "t");
        if (t) text += deepText(t);
      }
      if (child.name === "r") rPr ??= el(child, "rPr");
      else if (child.name === "endParaRPr") end ??= child;
    }
  }
  const look = rPr ?? end;
  const spoken = text !== "";
  const size = number(look, "sz");
  const face = attr(el(look, "latin"), "typeface");
  const caps = attr(look, "cap");
  const tcPr = el(tc, "tcPr");
  const anchor = attr(tcPr, "anchor");
  const on = (name: string): boolean => ["1", "true"].includes(attr(tc, name));

  return {
    text,
    covered: on("hMerge") || on("vMerge"),
    colSpan: number(tc, "gridSpan") ?? 1,
    rowSpan: number(tc, "rowSpan") ?? 1,
    fill: color(el(tcPr, "solidFill")),
    color: color(el(look, "solidFill")),
    bold: attr(look, "b") === "1",
    italic: attr(look, "i") === "1",
    fontSize: size === null ? null : fromHundredths(size),
    fontFamily: face === "" ? null : face,
    align: readAlign(algn),
    anchor: anchor === "ctr" ? "middle" : anchor === "b" ? "bottom" : "top",
    underline: spoken ? !["", "none"].includes(attr(look, "u")) : null,
    letterSpacing: spoken ? fromHundredths(number(look, "spc", true) ?? 0) : null,
    caps: spoken ? (["small", "all"].includes(caps) ? caps : "none") : null,
    insets: {
      left: number(tcPr, "marL") ?? DEFAULT_INSETS.left,
      right: number(tcPr, "marR") ?? DEFAULT_INSETS.right,
      top: number(tcPr, "marT") ?? DEFAULT_INSETS.top,
      bottom: number(tcPr, "marB") ?? DEFAULT_INSETS.bottom,
    },
    borders: {
      left: readBorder(el(tcPr, LINE_NAMES.left)),
      right: readBorder(el(tcPr, LINE_NAMES.right)),
      top: readBorder(el(tcPr, LINE_NAMES.top)),
      bottom: readBorder(el(tcPr, LINE_NAMES.bottom)),
    },
  };
}

function readBorder(line: XmlNode | undefined): Side {
  if (!line) return null;
  if (el(line, "noFill")) return false;
  const lineColor = opaque(el(line, "solidFill"));
  const width = attr(line, "w") === "" ? 9525 : number(line, "w");
  if (lineColor === null || width === null || width === 0) return null;
  const dash = attr(el(line, "prstDash"), "val");

  // A table rule is solid, dashed or dotted; any other pattern is drawn solid.
  return { width: fromEmu(width, 4), color: lineColor, ...(dash === "dash" || dash === "dot" ? { style: dash } : {}) };
}

/**
 * The rules most cells have, side by side, told apart by whether the side is the
 * table's own edge. Null when no cell states any.
 *
 * @param first whether the first of these rows is the table's first
 * @param last whether the last of these rows is the table's last
 */
function tableLines(rows: Cell[][], columnCount: number, first: boolean, last: boolean): Lines | null {
  const seen = Object.fromEntries(SIDES.map((side) => [side, { outer: [], inner: [] }])) as unknown as Record<
    SideName,
    { outer: Side[]; inner: Side[] }
  >;
  rows.forEach((row, r) => {
    row.forEach((cell, c) => {
      if (cell.covered) return;
      const edge = { left: c === 0, right: c === columnCount - 1, top: first && r === 0, bottom: last && r === rows.length - 1 };
      for (const side of SIDES) seen[side][edge[side] ? "outer" : "inner"].push(cell.borders[side]);
    });
  });
  const out = Object.fromEntries(
    SIDES.map((side) => [side, { outer: modal(seen[side].outer), inner: modal(seen[side].inner) }]),
  ) as unknown as Lines;

  return SIDES.some((side) => out[side].outer !== null || out[side].inner !== null) ? out : null;
}

/** Whether two sets of rules agree wherever the first one says anything. */
function agrees(lines: Lines, others: Lines): boolean {
  return SIDES.every((side) =>
    (["outer", "inner"] as const).every((place) => lines[side][place] === null || same(lines[side][place], others[side][place])),
  );
}

/**
 * The rules as a `borders` spec: `outer` and `inner` where the edge of the table
 * differs from the inside, then every side they do not account for. Null when no
 * spec can say it.
 *
 * @param lines changed to what the spec really says
 */
function borderSpec(lines: Lines): Any {
  const parted = ({ outer, inner }: { outer: Side; inner: Side }): boolean => outer !== null && inner !== null && !same(outer, inner);
  const split = SIDES.map((side) => lines[side]).find(parted);
  const stated: Partial<Record<SideName, Side>> = {};
  for (const side of SIDES) {
    const places = lines[side];
    if (split && same(places.outer ?? split.outer, split.outer) && same(places.inner ?? split.inner, split.inner)) {
      lines[side] = { outer: split.outer, inner: split.inner };
      continue;
    }
    if (parted(places)) return null;
    const line = places.outer ?? places.inner ?? DEFAULT_BORDER;
    stated[side] = line;
    lines[side] = { outer: line, inner: line };
  }

  return split ? { outer: split.outer, inner: split.inner, ...stated } : compact(stated);
}

/** One spec for four sides that agree; the sides themselves otherwise. */
function compact(stated: Partial<Record<SideName, Side>>): Any {
  const first = stated.left ?? null;
  return first !== null && SIDES.every((side) => same(stated[side] ?? null, first)) ? first : stated;
}

/** What a cell says about its rules that the table does not. */
function ownBorders(borders: Record<SideName, Side>, lines: Lines, edges: Record<SideName, boolean>): Any {
  const own: Partial<Record<SideName, Side>> = {};
  for (const side of SIDES) {
    if (borders[side] !== null && !same(borders[side], lines[side][edges[side] ? "outer" : "inner"])) own[side] = borders[side];
  }
  const count = Object.keys(own).length;
  return count === 0 ? null : count === 4 ? compact(own) : own;
}

/** A cell's insets where they are not the table's: with every side, when they are the ones a table has by itself. */
function ownInsets(insets: Insets): number | Record<string, number> {
  return differingSides(insets) ?? Object.fromEntries(SIDES.map((side) => [side, fromEmu(insets[side], 4)]));
}

/** Whether two values made here (scalars, and objects with their keys in one order) are the same. */
function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** The most common non-null value; a tie goes to the one seen first, so the three engines pick the same. */
function modal<T>(values: (T | null)[]): T | null {
  let best: T | null = null;
  let bestCount = 0;
  const seen = new Map<string, number>();
  for (const v of values) {
    if (v === null) continue;
    const key = JSON.stringify(v);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > bestCount) {
      best = v;
      bestCount = n;
    }
  }
  return best;
}
