/**
 * A text body as the deck writes one: `content`, `format` and the `style` the
 * words share. Mirrors PHP `Reader\TextBody` step for step.
 *
 * What every run or every paragraph has in common is style; what only some have
 * is markdown, where markdown has a way to say it, and is left out where it has
 * not. (A future list of what a read left out would be filled here: spacing that
 * differs between paragraphs or is stated in another unit, list markers that
 * differ or come from a symbol font, a slant that starts inside a word.)
 */
import { DesignUnits } from "../helpers/design-units";
import { Emu } from "../helpers/emu";
import { MarkdownInline } from "../helpers/markdown-inline";
import { attr, color, number } from "./drawing";
import { fromHundredths } from "./pixels";
import { deepText, el, type XmlNode } from "./xml";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Run {
  text: string;
  b: boolean;
  i: boolean;
  u: boolean;
  code: boolean;
  sz: number | null;
  color: string | null;
  font: string | null;
  face: string;
  spc: number | null;
  cap: string;
}

interface Paragraph {
  list: "char" | "number" | "none" | null;
  /** null for a character we could not repeat */
  marker: string | null;
  line: number | null;
  before: number | null;
  after: number | null;
  algn: string;
  runs: Run[];
}

interface Piece {
  text: string;
  b: boolean;
  i: boolean;
  code: boolean;
}

/** The colour the writer gives an inline code span. */
const CODE_COLOR = "#8B5CF6";

/** What `# `, `## ` and `### ` multiply the body size by; deeper ones only embolden. */
const HEADINGS: [level: number, multiplier: number][] = [
  [1, 1.8],
  [2, 1.45],
  [3, 1.2],
];

export interface ReadText {
  content: string;
  format: "plain" | "markdown";
  style: Record<string, Any>;
  /** whether it holds no words */
  empty: boolean;
}

/**
 * The body's words and their style, or null when there is no body.
 *
 * @param mono the mono face the deck records, or ""
 */
export function readText(body: XmlNode | undefined, mono: string): ReadText | null {
  if (!body) return null;
  const paragraphs = body.children.filter((c) => c.name === "p").flatMap((p) => readLines(p, mono));

  // A box set in a mono face throughout is a box with that typeface, not a box
  // of code spans, which the writer sets in the deck's own mono face and colours.
  // Nor is a run that holds nothing, or the character that ends a code span.
  const spoken = words(paragraphs);
  const face = spoken[0]?.face ?? "";
  const throughout = spoken[0]?.code === true && spoken.every((r) => r.face === face && (face !== mono || r.color !== CODE_COLOR));
  for (const paragraph of paragraphs) {
    for (const run of paragraph.runs) {
      if (run.code && (throughout || run.text === "" || run.text.includes("`"))) {
        run.code = false;
        run.font = run.face;
      }
    }
  }

  const marker = listMarker(paragraphs);
  const [headings, base] = findHeadings(paragraphs);
  // Bold and italic shared by EVERY run are the element's style, so they carry no
  // markers. Decided over the element rather than per paragraph: a bold paragraph
  // inside an otherwise plain box used to lose its weight. A heading is bold
  // because it is a heading, so it has no say in it.
  const plain = words(paragraphs.filter((_, i) => !headings.has(i)));
  const all = words(paragraphs);
  const bold = plain.length > 0 && plain.every((r) => r.b);
  const italic = all.length > 0 && all.every((r) => r.i);

  const raw: string[] = [];
  const marked: string[] = [];
  let markdown = false;
  paragraphs.forEach((paragraph, i) => {
    const level = headings.get(i);
    const prefix = level !== undefined ? "#".repeat(level) + " " : paragraph.list !== null ? "- " : "";
    const [line, decorated] = readLine(paragraph.runs, prefix, bold || level !== undefined, italic);
    marked.push(line);
    raw.push(paragraph.runs.map((r) => r.text).join(""));
    markdown ||= decorated;
  });
  const lines = markdown ? marked : raw;

  return {
    content: lines.join("\n"),
    format: markdown ? "markdown" : "plain",
    style: readStyle(body, paragraphs, plain, base, marker),
    empty: lines.join("") === "",
  };
}

/** The runs that hold any text. */
function words(paragraphs: Paragraph[]): Run[] {
  return paragraphs.flatMap((p) => p.runs).filter((r) => r.text !== "");
}

/** The value every item has, or null when they differ or there are none. */
function shared<T, V extends string | number | null>(items: T[], of: (item: T) => V): V | null {
  const first = items.length > 0 ? of(items[0]!) : null;
  return items.every((item) => of(item) === first) ? first : null;
}

/**
 * A paragraph's lines, each as a paragraph: a deck has no other way to say that a
 * line ends. Only the first carries the list marker. A field is the text it shows.
 */
function readLines(p: XmlNode, mono: string): Paragraph[] {
  const pPr = el(p, "pPr");
  let runs: Run[] = [];
  const lines: Run[][] = [runs];
  let end: XmlNode | undefined;
  for (const child of p.children) {
    if (child.name === "r" || child.name === "fld") {
      const t = el(child, "t");
      runs.push(readRun(el(child, "rPr"), t ? deepText(t) : "", mono));
    } else if (child.name === "br") {
      // Without words, how they would look is all there is to read.
      if (runs.length === 0) runs.push(readRun(el(child, "rPr"), "", mono));
      lines.push((runs = []));
    } else if (child.name === "endParaRPr") {
      end = child;
    }
  }
  if (runs.length === 0 && end) runs.push(readRun(end, "", mono));

  // A list by its character, by numbers, or (as the writer says it) with no
  // marker.
  let list: Paragraph["list"] = null;
  let marker: string | null = null;
  const char = el(pPr, "buChar");
  const auto = el(pPr, "buAutoNum");
  if (char) {
    list = "char";
    const value = attr(char, "char");
    const face = attr(el(pPr, "buFont"), "typeface");
    marker = ["", "Arial"].includes(face) && !["", "none", "number"].includes(value) ? value : null;
  } else if (auto && attr(auto, "type") === "arabicPeriod" && ["", "1"].includes(attr(auto, "startAt"))) {
    list = marker = "number";
  } else if (el(pPr, "buNone") && attr(pPr, "indent") === "-228600" && attr(pPr, "marL") === "228600") {
    list = marker = "none";
  }

  const look = {
    list,
    marker,
    line: number(el(el(pPr, "lnSpc"), "spcPct"), "val"),
    before: number(el(el(pPr, "spcBef"), "spcPts"), "val"),
    after: number(el(el(pPr, "spcAft"), "spcPts"), "val"),
    algn: attr(pPr, "algn"),
  };
  return lines.map((line, i) => ({ ...look, ...(i > 0 ? { list: null, marker: null } : {}), runs: line }));
}

function readRun(rPr: XmlNode | undefined, text: string, mono: string): Run {
  const face = attr(el(rPr, "latin"), "typeface");
  const code = isMono(face, mono);
  return {
    text,
    b: attr(rPr, "b") === "1",
    i: attr(rPr, "i") === "1",
    u: !["", "none"].includes(attr(rPr, "u")),
    code,
    sz: number(rPr, "sz"),
    color: color(el(rPr, "solidFill")),
    font: code || face === "" ? null : face,
    face,
    spc: number(rPr, "spc", true),
    cap: attr(rPr, "cap"),
  };
}

/**
 * Whether a typeface is a mono one: the face the deck RECORDED, then the name.
 * The name alone was enough while the writer always wrote Consolas; "Fira Code"
 * has none of these words in it. The name stays because it is the only thing to
 * go by in a file from anywhere else.
 */
function isMono(face: string, mono: string): boolean {
  const name = lower(face);
  return (
    name !== "" && (name === lower(mono) || name.includes("consola") || name.includes("mono") || name.includes("courier"))
  );
}

/** ASCII lower case, which is what PHP's `strtolower` does. */
function lower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * The one marker the box's lists use, as `style.bullet` has it; null for the
 * round one, and for markers that differ or cannot be repeated. In a box that
 * mixes them only the lines with a character stay a list.
 */
function listMarker(paragraphs: Paragraph[]): string | null {
  const marker = shared(
    paragraphs.filter((p) => p.list !== null),
    (p) => p.marker,
  );
  if (marker !== null) return marker === "•" ? null : marker;
  for (const paragraph of paragraphs) {
    if (paragraph.list !== "char") paragraph.list = null;
  }
  return null;
}

/**
 * Which paragraphs are headings, and the size of the text they stand over: those
 * that are bold throughout and exactly as much larger as the writer makes a
 * heading. Only when that accounts for the size of every paragraph.
 *
 * @returns paragraph index => level, and the size
 */
function findHeadings(paragraphs: Paragraph[]): [Map<number, number>, number | null] {
  const none: [Map<number, number>, null] = [new Map(), null];
  const sizes = new Map<number, number>();
  const bold = new Map<number, boolean>();
  for (const [i, paragraph] of paragraphs.entries()) {
    const spoken = words([paragraph]);
    if (spoken.length === 0) continue;
    const size = shared(spoken, (r) => r.sz);
    if (size === null) return none;
    sizes.set(i, size);
    bold.set(i, paragraph.list === null && spoken.every((r) => r.b));
  }
  const smallest = [...sizes.values()].reduce((a, b) => Math.min(a, b), Infinity);
  if (smallest === 0 || [...sizes.values()].every((size) => size === smallest)) return none;

  // The smallest is the text. Or the box holds nothing but headings, and the text
  // is the whole number of pixels they are multiples of.
  const bases = [fromHundredths(smallest), ...HEADINGS.map(([, multiplier]) => Math.floor(smallest / multiplier / 37.5 + 0.5))];
  for (const [n, base] of bases.entries()) {
    const pt = DesignUnits.fontPt(base, {});
    const levels = new Map(HEADINGS.map(([level, multiplier]) => [Emu.hundredthsOfPoint(pt * multiplier), level]));
    const found = new Map<number, number>();
    let accounted = true;
    for (const [i, size] of sizes) {
      if (n === 0 && size === smallest) continue;
      const level = levels.get(size);
      if (!bold.get(i) || level === undefined) {
        accounted = false;
        break;
      }
      found.set(i, level);
    }
    if (accounted) return [found, base];
  }

  return none;
}

/**
 * One paragraph as a line of markdown, and whether it says anything plain text
 * would not.
 *
 * @param prefix the heading or list marker
 */
function readLine(runs: Run[], prefix: string, allBold: boolean, allItalic: boolean): [string, boolean] {
  let pieces: Piece[] = runs.map((run) => ({
    text: run.text,
    b: run.b && !allBold,
    i: run.i && !allItalic,
    code: run.code,
  }));
  // A marker cannot stand beside a space, so the spaces at either end of a
  // slanted or bold stretch are left outside it. They look the same there.
  for (const key of ["i", "b"] as const) {
    pieces = outside(joined(pieces), key, false);
    pieces = joined(outside(pieces, key, true));
  }
  // The space after `# ` belongs to the marker, however much there is.
  if (prefix[0] === "#") {
    pieces[0]!.text = pieces[0]!.text.replace(/^[ \t]+/, "");
    pieces = joined(pieces);
    if (pieces.length === 0) return ["", false];
  }

  let line = mark(pieces, false);
  pieces = joined(pieces);
  // The writer's own reading of the line decides whether it says what the runs
  // do. Where the words themselves look like markers they are escaped.
  if (!samePieces(joined(MarkdownInline.tokenize(line)), pieces)) {
    line = mark(pieces, true);
  }
  if (prefix === "" && (MarkdownInline.headingPrefix(line)[0] > 0 || MarkdownInline.bulletPrefix(line)[0])) {
    line = "\\" + line;
  }

  return [prefix + line, prefix !== "" || pieces.some((r) => r.b || r.i || r.code)];
}

function samePieces(a: Piece[], b: Piece[]): boolean {
  return a.length === b.length && a.every((p, i) => p.text === b[i]!.text && alike(p, b[i]!));
}

function alike(a: Piece, b: Piece): boolean {
  return a.b === b.b && a.i === b.i && a.code === b.code;
}

/** The runs with the spaces that start each stretch of `key`, `b` or `i` (or end it), taken out of it. */
function outside(runs: Piece[], key: "b" | "i", end: boolean): Piece[] {
  const out: Piece[] = [];
  let within = false;
  for (const given of end ? [...runs].reverse() : runs) {
    const run = { ...given };
    if (run[key] && !within && !run.code) {
      const text = run.text;
      let a = 0;
      let z = text.length;
      if (end) while (z > 0 && " \t".includes(text[z - 1]!)) z--;
      else while (a < z && " \t".includes(text[a]!)) a++;
      const core = text.slice(a, z);
      if (core !== text) {
        out.push({ ...run, text: end ? text.slice(z) : text.slice(0, a), [key]: false });
        run.text = core;
      }
      if (core === "") continue;
    }
    within = run[key];
    out.push(run);
  }
  return end ? out.reverse() : out;
}

/**
 * The runs with neighbours that look the same made one. DrawingML splits text
 * into runs for reasons that have nothing to do with emphasis, and a marker per
 * run would close a span and open it again, which reads as the inverse.
 */
function joined(runs: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const run of runs) {
    if (run.text === "") continue;
    const last = out[out.length - 1];
    if (last && alike(last, run)) {
      last.text += run.text;
    } else {
      out.push({ text: run.text, b: run.b, i: run.i, code: run.code });
    }
  }
  return out;
}

/** The runs with their markers. A slant that starts inside a word cannot be marked, so it is dropped, from `runs` too. */
function mark(runs: Piece[], escape: boolean): string {
  let line = "";
  let b = false;
  let i = false;
  runs.forEach((run, n) => {
    const word = /[A-Za-z0-9_]/.test(line.slice(-1));
    if (word && run.i && !i && !b && !run.b) run.i = false;
    const between = markers(b, i, run.b, run.i, word);
    const text = run.code ? "`" + run.text + "`" : escape ? escaped(run.text, n < runs.length - 1 || run.b || run.i) : run.text;
    line += between + text;
    b = run.b;
    i = run.i;
  });
  return line + markers(b, i, false, false, false);
}

/**
 * What stands between two runs: the end of one emphasis and the start of the
 * next. A slant cannot start right after a letter, so inside bold text the bold
 * is closed and opened again in front of it.
 */
function markers(b: boolean, i: boolean, nextB: boolean, nextI: boolean, word: boolean): string {
  if (i === nextI) {
    return b === nextB ? "" : i ? "**" : (b ? "**" : "") + (nextB ? "**" : "");
  }
  if (b === nextB && !(b && nextI && word)) return "*";
  return (b ? "**" : "") + (i ? "*" : "") + (nextB ? "**" : "") + (nextI ? "*" : "");
}

/** Words with a backslash before every character that would be read as a marker. */
function escaped(text: string, markerFollows: boolean): string {
  const out = text.replace(/\\(?=[!-/:-@[-`{-~])|[*_`]/g, "\\$&");
  return markerFollows && out.endsWith("\\") ? out + "\\" : out;
}

/**
 * What the whole body shares.
 *
 * @param plain the runs of the paragraphs that are not headings
 */
function readStyle(body: XmlNode, paragraphs: Paragraph[], plain: Run[], base: number | null, marker: string | null): Record<string, Any> {
  const spoken = words(paragraphs);
  // An empty box says how its words would look.
  const all = spoken.length > 0 ? spoken : paragraphs.flatMap((p) => p.runs);
  const text = spoken.length > 0 ? plain : all;
  const first = (text.length > 0 ? text : all).find((r) => !r.code);

  const style: Record<string, Any> = {};
  const size = first?.sz ?? all[0]?.sz ?? null;
  if (base !== null) style.fontSize = base;
  else if (size !== null) style.fontSize = fromHundredths(size);
  if (text.length > 0 && text.every((r) => r.b)) style.weight = 700;
  if (all.length > 0 && all.every((r) => r.i)) style.italic = true;
  if (all.length > 0 && all.every((r) => r.u)) style.underline = true;
  if (first && first.color !== null) style.color = first.color;
  if (first && first.font !== null) style.fontFamily = first.font;

  const align = readAlign(paragraphs[0]?.algn);
  if (align !== null) style.align = align;
  const anchor = attr(el(body, "bodyPr"), "anchor");
  if (anchor === "ctr") style.verticalAlign = "middle";
  else if (anchor === "b") style.verticalAlign = "bottom";

  const line = shared(paragraphs, (p) => p.line);
  if (line !== null) style.lineHeight = line / 100000;
  const before = shared(paragraphs, (p) => p.before);
  if (before !== null) style.spaceBefore = fromHundredths(before);
  const after = shared(paragraphs, (p) => p.after);
  if (after !== null) style.spaceAfter = fromHundredths(after);
  const spacing = shared(all, (r) => r.spc);
  if (spacing !== null) style.letterSpacing = fromHundredths(spacing);
  const caps = shared(all, (r) => r.cap);
  if (caps === "small" || caps === "all") style.caps = caps;
  if (marker !== null) style.bullet = marker;

  return style;
}

/** An `algn` in the deck's words; null for left, which is what nothing means. */
export function readAlign(algn: string | undefined): "center" | "right" | "justify" | null {
  return algn === "ctr" ? "center" : algn === "r" ? "right" : algn === "just" ? "justify" : null;
}
