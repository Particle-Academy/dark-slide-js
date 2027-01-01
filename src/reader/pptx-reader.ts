/**
 * Best-effort PPTX → Deck reader. Faithful 1:1 port of PHP
 * `DarkSlide\Reader\PptxReader`. Uses the vendored zip + XML parser instead of
 * ZipArchive / SimpleXML.
 *
 * **read() is a pure function of its bytes.** The same package read twice — in
 * the same second or a year apart, here or on another machine — comes back as
 * an identical structure, down to every generated id. That is a contract
 * rather than a property of the current code: consumers store reads and diff
 * them, and one clock- or RNG-derived field turns a diff of unchanged content
 * into a whole-deck replace. Nothing here may put `Date.now()`, `Math.random()`
 * or the environment into a value it returns.
 *
 * **That diff is YOURS, not this package's.** `Differ`, `Reducer` and the
 * `DeckOp` vocabulary exist only in the PHP package — there is no diff surface
 * here, and nothing in this repo guards the property described above on your
 * behalf. This docblock used to describe the failure without saying where the
 * differ lived, which reads as a promise that something upstream handles it.
 * It does not. What this package owes you is a pure `read()`; comparing two
 * reads is your code, and the guard worth copying is "does the diff mention the
 * part that did not change?" — threshold-free, because a whole-deck replace
 * satisfies every bound (it is one operation, and smaller than the .pptx).
 *
 * **The id is a function of the CONTENT, never of the package bytes.** That
 * distinction took three attempts to state correctly, so it is worth being
 * blunt about: a digest of the bytes identifies a SERIALISATION, and two
 * serialisations of one deck are not byte-equal. 0.8.1 hashed the whole
 * package, which followed the writer's clock. 0.8.2 excluded the clock-bearing
 * part, which removed ONE source of byte variance and left the rest — a deck
 * carrying a shape or a code block still re-serialises to different
 * `ppt/slides/slideN.xml` bytes, so the id still moved while the structure sat
 * perfectly still. `contentDigest()` hashes what this method RETURNS.
 *
 * The consequence to hold on to: **any two byte layouts that read to the same
 * structure get the same id.** It does NOT follow that a file from another
 * producer and a DarkSlide-authored file of "the same deck" agree — that holds
 * only as far as `read()` normalises them to the same structure, which is not
 * promised here and is not what this guarantees.
 */

import { DesignUnits } from "../helpers/design-units";
import { Emu, phpRound } from "../helpers/emu";
import { coverRect, imageSize, sameShape } from "../helpers/image-fit";
import { isAllowedLink } from "../helpers/link";
import { archiveLimits, DEFAULT_LIMITS, limitsFrom, type Limits } from "../limits";
import type { ReadOptions } from "../schema/types";
import { readCode } from "./code-block";
import { attr, color, fillColor, number } from "./drawing";
import { fromEmu, simplest } from "./pixels";
import { rawAttribute, rawBetween, rawTag } from "./raw-part";
import { readTable } from "./table-reader";
import { boxPadding, boxRadius, boxStyle } from "./text-box";
import { scaleLengths } from "./slide-scale";
import { readText } from "./text-body";
import { colorMap, ThemeColors } from "./theme-colors";
import { readAnimations, readTransition } from "./slide-motion";
import { placeInGroups, type Box, type GroupSpace } from "./group-placement";
import { bodyText, decodePart, deepText, parseXml, partIsRefused, el, els, at, type XmlNode } from "./xml";
import { crc32 } from "../zip";
import { sourceKind, TEMPLATE } from "../zip/office-template";
import { SourceArchive } from "../zip/source-archive";

const UTF8 = new TextDecoder("utf-8");
const ENCODER = new TextEncoder();

/** Reused across canonicalize() calls; `feed` consumes synchronously, so sharing is safe. */
const NUMBER_BYTES = new Uint8Array(8);
const NUMBER_VIEW = new DataView(NUMBER_BYTES.buffer);

/**
 * Feed one value to the digest in a form all three engines agree on.
 *
 * This is a CANONICAL ENCODING and its rules are the contract, not an
 * implementation detail — the PHP and Python engines implement the same one and
 * the reader-parity suites compare the resulting id, so a divergence here is a
 * divergence in the id. Spelled out:
 *
 *   null          `~`
 *   true / false  `T` / `F`
 *   number        `#` then the eight bytes of the IEEE-754 binary64, big endian
 *   string        `s`, the UTF-8 BYTE length in decimal, `:`, then the bytes
 *   empty [] / {} `e`
 *   array         `[` then each item, then `]`
 *   object        `{` then each key then its value, keys ascending, then `}`
 *
 * Three of those choices are load-bearing:
 *
 * **Numbers go in as raw IEEE bits, never as text.** The three languages
 * disagree about the TYPE of a number — PHP's `int / int` is an int when it
 * divides exactly, Python's `/` is always a float, JS has only doubles — and
 * about how a float RENDERS: PHP's depends on the `serialize_precision` ini
 * setting, which a consumer can change underneath us. Bit patterns have no such
 * freedom. Two finite doubles that compare equal have identical bits, and both
 * parity suites already assert the engines read numerically equal values, so
 * agreement here follows from a property that is already tested. `-0` is the one
 * exception to that and is normalised; non-finite values cannot occur in a deck
 * and are mapped to a marker rather than trusted.
 *
 * **Strings are length-prefixed**, so there is no escaping convention for three
 * languages to agree on.
 *
 * **An empty array and an empty object collapse to ONE marker.** PHP cannot tell
 * them apart — `[]` is both — so a table row with no cells is `[]` there and
 * `{}` here. Both parity suites already normalise the two together, which is the
 * estate deciding that distinction is not meaningful; a digest depending on it
 * would depend on something already ruled meaningless.
 *
 * Keys are sorted rather than taken in insertion order. JS's default sort is
 * UTF-16 code-unit order, which matches PHP's byte order and Python's code-point
 * order for everything below U+10000. Every key a read deck contains is
 * machine-generated ASCII, which the purity suite checks rather than assumes.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function canonicalize(value: any, feed: (bytes: Uint8Array) => void): void {
  if (value === null || value === undefined) {
    feed(ENCODER.encode("~"));
    return;
  }
  if (typeof value === "boolean") {
    feed(ENCODER.encode(value ? "T" : "F"));
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      feed(ENCODER.encode("?"));
      return;
    }
    // `-0 === 0` is true, so this collapses negative zero, whose bits differ.
    NUMBER_VIEW.setFloat64(0, value === 0 ? 0 : value, false);
    feed(ENCODER.encode("#"));
    feed(NUMBER_BYTES);
    return;
  }
  if (typeof value === "string") {
    const bytes = ENCODER.encode(value);
    feed(ENCODER.encode("s" + bytes.length + ":"));
    feed(bytes);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      feed(ENCODER.encode("e"));
      return;
    }
    feed(ENCODER.encode("["));
    for (const item of value) canonicalize(item, feed);
    feed(ENCODER.encode("]"));
    return;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as object).sort();
    if (keys.length === 0) {
      feed(ENCODER.encode("e"));
      return;
    }
    feed(ENCODER.encode("{"));
    for (const key of keys) {
      canonicalize(key, feed);
      canonicalize((value as Record<string, unknown>)[key], feed);
    }
    feed(ENCODER.encode("}"));
    return;
  }

  // Unreachable for a deck, which is arrays, objects and scalars all the way down.
  feed(ENCODER.encode("?"));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function base64Encode(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  // eslint-disable-next-line no-undef
  return btoa(bin);
}

/** PHP basename of a path. */
function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1]!;
}

/** PHP dirname of a path. */
function dirname(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "." : path.slice(0, idx);
}

/** Lowercased file extension (no dot). */
function extension(path: string): string {
  const base = basename(path);
  const idx = base.lastIndexOf(".");
  return idx < 0 ? "" : base.slice(idx + 1).toLowerCase();
}

/** First descendant (self excluded) with the given local name, depth-first. */
function descendant(node: XmlNode | undefined, name: string): XmlNode | undefined {
  if (!node) return undefined;
  for (const child of node.children) {
    if (child.name === name) return child;
    const found = descendant(child, name);
    if (found) return found;
  }
  return undefined;
}

/** All descendants (self excluded) with the given local name, document order. */
function descendants(node: XmlNode | undefined, name: string): XmlNode[] {
  const out: XmlNode[] = [];
  if (!node) return out;
  for (const child of node.children) {
    if (child.name === name) out.push(child);
    out.push(...descendants(child, name));
  }
  return out;
}

/** Holds an element's id in the file until its slide has been read; never returned. */
const SHAPE_ID = "#shape";
/** The same for how many paragraphs it has, which is not how many lines. */
const PARAGRAPHS = "#paragraphs";

/** The names the writer gives its layouts, with the type it gives each. */
const LAYOUTS = new Map<string, [layout: string, type: string]>([
  ["Title", ["title", "title"]],
  ["Title Content", ["title-content", "obj"]],
  ["Two Column", ["two-column", "twoObj"]],
  ["Section Divider", ["section-divider", "secHead"]],
  ["Image Text", ["image-text", "picTx"]],
  ["Text Image", ["text-image", "picTx"]],
  ["Quote", ["quote", "obj"]],
]);

const SHAPES = new Map([
  ["rect", "rect"],
  ["roundRect", "rounded-rect"],
  ["ellipse", "ellipse"],
  ["triangle", "triangle"],
  ["line", "line"],
  ["rightArrow", "arrow"],
]);

/** `target` is the part in the package, `raw` the target as written. */
interface Rel {
  type: string;
  target: string;
  raw: string;
  external: boolean;
}

/** What `known` holds for a part, or what `read` makes of it the first time. */
function once<T>(known: Map<string, T>, part: string | null, read: () => T): T {
  const key = part ?? "";
  if (!known.has(key)) known.set(key, read());
  return known.get(key)!;
}

/** A pristine chart is resolved separately for each slide, without recursive copying. */
function copyTree(source: XmlNode): XmlNode {
  const copy = (node: XmlNode): XmlNode => ({ name: node.name, attrs: { ...node.attrs }, text: node.text, children: [] });
  const root = copy(source);
  const pending: Array<[XmlNode, XmlNode]> = [[source, root]];
  while (pending.length) {
    const [from, to] = pending.pop()!;
    for (const child of from.children) {
      const next = copy(child);
      to.children.push(next);
      pending.push([child, next]);
    }
  }
  return root;
}

export class PptxReader {
  /** The groups around the element being read, outermost first. */
  private groups: GroupSpace[] = [];

  private currentSlideRels: Record<string, Rel> = {};
  /**
   * What the current slide's colour names mean: its theme's colours, and its
   * colour map. A chart on it uses them too.
   */
  private currentColors: SlideColors = { theme: new ThemeColors(null), map: new Map() };
  /** The same by layout part, so each master and theme is read once. */
  private readonly layoutColors = new Map<string, SlideColors>();
  /**
   * What else is read once however many slides or layouts name the part: the
   * relationships of layouts and masters, the themes' colours, the masters'
   * colour maps, and the names of the layouts.
   */
  private readonly shared = {
    rels: new Map<string, Record<string, Rel>>(),
    themes: new Map<string, SlideColors["theme"]>(),
    maps: new Map<string, SlideColors["map"]>(),
    names: new Map<string, string>(),
  };

  /** Parsed once per read; a chart stays unresolved until copied for its slide. */
  private readonly notesParts = new Map<string, string>();
  private readonly chartParts = new Map<string, XmlNode | null>();
  /** One data URI per stored media part, shared by its uses. */
  private readonly mediaParts = new Map<string, string | null>();

  /** What this read keeps to. */
  private limits: Required<Limits> = DEFAULT_LIMITS;

  /** What is left of `maxCodeCharacters` and `maxBlankChartPoints`. */
  private budget = { code: 0, points: 0 };

  /**
   * The mono typeface this deck was written with, read back from the theme's
   * `<a:extLst>`. Empty when the package does not record one — anything not
   * written by a current DarkSlide — in which case the name sniff below is the
   * only signal available.
   */
  private monoTypeface = "";
  private parts: Record<string, Uint8Array> = {};
  /** The same parts; one that is parsed comes from here, which checks it. */
  private zip: SourceArchive | null = null;

  /**
   * The slide size from `<p:sldSz>`, so geometry comes back as fractions of THIS
   * slide. Every conversion used to assume 16:9 at 10in, which read a 4:3 deck's
   * positions back wrong.
   */
  private slideWidthEmu = Emu.DEFAULT_SLIDE_WIDTH;
  private slideHeightEmu = Emu.DEFAULT_SLIDE_HEIGHT;

  /**
   * The 1-based number of the slide being parsed, and how many fallback ids
   * have been minted for it. Together they replace a `Math.random()` fallback
   * for elements whose `<p:cNvPr>` carries no `name`. Numbering PER SLIDE is
   * deliberate: inserting one shape into slide 1 then shifts only slide 1's ids
   * instead of renumbering every element after it, which would turn a
   * one-element edit into a whole-deck diff — the same failure the clock id
   * caused, reached by an edit rather than by time.
   */
  private slideNumber = 0;
  private slideFallbackIds = 0;

  /**
   * An id for an element whose `<p:cNvPr>` carries no `name` to borrow one
   * from, or an empty one: its position in the file, as `imported-<slide>-<nth>`.
   * A deck's ids must say something. Asked for only when the name is missing, so
   * the numbering stays tied to the file rather than to how many elements were
   * parsed.
   */
  private nextFallbackId(prefix = "imported-"): string {
    this.slideFallbackIds++;

    return prefix + this.slideNumber + "-" + this.slideFallbackIds;
  }

  /** Read a PPTX file's bytes into a Deck schema object. */
  read(bytes: Uint8Array, options: ReadOptions = {}): Record<string, unknown> {
    return this.fromBytes(bytes, options);
  }

  fromBytes(bytes: Uint8Array, options: ReadOptions = {}): Record<string, unknown> {
    this.limits = limitsFrom(options);
    // Everything this read returns is derived from these bytes, here or below.
    // The counters start over on every call because one reader instance may be
    // handed a second file.
    this.slideNumber = 0;
    this.slideFallbackIds = 0;
    this.budget = { code: this.limits.maxCodeCharacters, points: this.limits.maxBlankChartPoints };
    for (const known of [this.layoutColors, ...Object.values(this.shared), this.notesParts, this.chartParts, this.mediaParts]) known.clear();

    const zip = SourceArchive.open(bytes, archiveLimits(this.limits));
    // Classified first: a .potm or a cross-family declaration is refused before
    // any part is parsed.
    const kind = sourceKind(zip);
    const parts: Record<string, Uint8Array> = Object.create(null);
    for (const name of zip.names()) parts[name] = zip.raw(name)!;
    this.parts = parts;
    this.zip = zip;
    try {
      const deck = this.extract();
      // Stamped HERE rather than inside extract() because extract() has early
      // returns for a malformed package, and an id that some return paths skip is
      // worse than one that is wrong.
      deck.id = "imported-" + this.contentDigest(deck);
      // After the digest, deliberately: a .potx and its .pptx twin hold the same
      // content and so read to the same id. sourceKind says what the PACKAGE was
      // declared as, which is not content.
      if (kind === TEMPLATE) deck.sourceKind = TEMPLATE;
      return deck;
    } finally {
      this.notesParts.clear();
      this.chartParts.clear();
      this.mediaParts.clear();
    }
  }

  /**
   * The deck id: CRC-32 over a canonical encoding of the DECK, as eight
   * lowercase hex digits. Not of the package — see the note on this class.
   *
   * `id` is removed first, because it is the value being computed. Nothing else
   * is removed: every other field is either read out of the file or derived
   * deterministically from it (`imported-slide-N`, and an element's positional
   * fallback id), so all of it is content.
   */
  private contentDigest(deck: Record<string, unknown>): string {
    const content: Record<string, unknown> = { ...deck };
    delete content.id;

    let crc = 0;
    canonicalize(content, (chunk) => {
      crc = crc32(chunk, crc);
    });

    return crc.toString(16).padStart(8, "0");
  }

  /**
   * The mono typeface recorded in `theme1.xml`'s `<a:extLst>`, or `""`.
   *
   * Deliberately a regex rather than a parse: this runs before the deck is
   * built, the element is one attribute deep, and a theme part that does not
   * carry the extension is the common case rather than an error.
   */
  private readMonoTypeface(): string {
    const xml = this.readablePart("ppt/theme/theme1.xml");
    if (xml === false) {
      return "";
    }

    const typeface = rawAttribute(xml, "ds:monoFont", "typeface");
    return typeface !== null
      ? typeface
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&")
      : "";
  }

  private getPart(name: string, again = false): string | false {
    const p = this.zip?.read(name, again) ?? null;
    return p === null ? false : decodePart(p);
  }

  /** A part read with patterns rather than parsed, which the gate still has to pass. */
  private readablePart(name: string): string | false {
    const p = this.zip?.read(name) ?? null;
    return p === null || partIsRefused(p) ? false : UTF8.decode(p);
  }

  private extract(): Record<string, unknown> {
    const deck: Record<string, Any> = {
      // Filled in by fromBytes() once the deck is complete — the digest is over
      // the content, so it cannot exist before the content does. Declared first
      // so the returned key order is unchanged.
      id: "",
      title: this.readCoreText("title") ?? "Imported",
      theme: { name: "imported" },
      slides: [],
    };

    this.monoTypeface = this.readMonoTypeface();
    Object.assign(deck.theme, this.readTheme());
    this.readSlideSize();
    // 16:9 is the default and says nothing, whatever its size: the writer's slide
    // is 10in wide. Any other shape is part of the deck and comes back as its
    // aspect ratio.
    if (this.writtenHeight() !== Emu.DEFAULT_SLIDE_HEIGHT) {
      // A JS number is always a double. PHP casts explicitly, because its
      // `int / int` is an int when it divides exactly (a 2:1 slide read back as 2).
      deck.theme.aspectRatio = this.slideWidthEmu / this.slideHeightEmu;
    }

    const presentationRels = this.getPart("ppt/_rels/presentation.xml.rels");
    if (presentationRels === false) {
      return deck;
    }

    this.slideParts(presentationRels).forEach((slidePart, i) => {
      const slideXml = this.getPart(slidePart);
      if (slideXml === false) {
        return;
      }
      const slideRels = this.getPart(dirname(slidePart) + "/_rels/" + basename(slidePart) + ".rels") || "";
      const notes = this.readNotesFor(slideRels, dirname(slidePart));
      this.currentSlideRels = this.parseRels(slideRels, dirname(slidePart));
      this.slideNumber = i + 1;
      this.slideFallbackIds = 0;

      this.currentColors = this.colorsOfLayout();

      const slide = this.parseSlide(slideXml, "imported-slide-" + (i + 1), notes);
      slide.layout = this.layoutName();
      deck.slides.push(slide);
    });

    // Each only when the file has it. "Dark Slide" is what the writer says when a
    // deck names no author.
    const metadata: Record<string, Any> = {};
    const author = this.readCoreText("creator");
    if (author !== null && author !== "" && author !== "Dark Slide") {
      metadata.author = author;
    }
    const embeddedFonts = this.readEmbeddedFonts();
    if (embeddedFonts.length > 0) {
      metadata.embeddedFonts = embeddedFonts;
    }
    if (Object.keys(metadata).length > 0) {
      deck.metadata = metadata;
    }

    return deck;
  }

  /**
   * The theme's colours and fonts, in the deck's own keys. Mirrors PHP
   * `PptxReader::readTheme`: background = lt1, text = dk1, accent = accent1,
   * muted = dk2, surface = lt2; heading = major font, body = minor font; mono
   * only when NAMED (the writer's Consolas default is not reported, so a read
   * stays a fixed point of write-then-read).
   */
  private readTheme(): Record<string, Any> {
    const xml = this.getPart("ppt/theme/theme1.xml");
    const root = xml === false ? null : parseXml(xml);
    if (!root) {
      return {};
    }

    const clrScheme = descendant(root, "clrScheme");
    const colors: Record<string, string> = {};
    for (const [key, slot] of [
      ["background", "lt1"],
      ["text", "dk1"],
      ["accent", "accent1"],
      ["muted", "dk2"],
      ["surface", "lt2"],
    ] as const) {
      const node = el(clrScheme, slot);
      const hex = node ? schemeHex(node) : null;
      if (hex !== null) {
        colors[key] = "#" + hex;
      }
    }

    const fontScheme = descendant(root, "fontScheme");
    const fonts: Record<string, string> = {};
    for (const [key, slot] of [
      ["heading", "majorFont"],
      ["body", "minorFont"],
    ] as const) {
      const face = at(el(el(fontScheme, slot), "latin"), "typeface") ?? "";
      if (face !== "") {
        fonts[key] = face;
      }
    }
    if (this.monoTypeface !== "" && this.monoTypeface !== "Consolas") {
      fonts.mono = this.monoTypeface;
    }

    const out: Record<string, Any> = {};
    if (Object.keys(colors).length > 0) out.colors = colors;
    if (Object.keys(fonts).length > 0) out.fonts = fonts;
    return out;
  }

  /**
   * The layout a slide was written with: one of ours, by the name and the type
   * the writer gave it. Any other is `blank`, because a layout of another program
   * places things, and ours do not. Mirrors PHP `PptxReader::layoutName`.
   */
  private layoutName(): string {
    const layout = related(this.currentSlideRels, "/slideLayout");
    return once(this.shared.names, layout, () => {
      const root = this.tree(layout);
      const known = root ? LAYOUTS.get(attr(el(root, "cSld"), "name")) : undefined;
      return root && known && known[1] === attr(root, "type") ? known[0] : "blank";
    });
  }

  /**
   * What colour names mean on a slide with the current one's layout: the colours of
   * its master's theme, and the master's colour map unless the layout has its own.
   */
  private colorsOfLayout(): SlideColors {
    const layout = related(this.currentSlideRels, "/slideLayout");
    const known = this.layoutColors.get(layout ?? "");
    if (known) return { ...known };
    const master = related(this.relsOf(layout), "/slideMaster");
    const theme = related(this.relsOf(master), "/theme");
    const own = mapOverride(this.tree(layout));
    const colors = {
      theme: once(this.shared.themes, theme, () => new ThemeColors(this.tree(theme))),
      map: own ? colorMap(own) : once(this.shared.maps, master, () => colorMap(el(this.tree(master) ?? undefined, "clrMap"))),
    };
    this.layoutColors.set(layout ?? "", colors);
    return { ...colors };
  }

  private relsOf(part: string | null): Record<string, Rel> {
    return part === null ? {} : once(this.shared.rels, part, () => this.parseRels(this.getPart(dirname(part) + "/_rels/" + basename(part) + ".rels") || "", dirname(part)));
  }

  private tree(part: string | null): XmlNode | null {
    const xml = part === null ? false : this.getPart(part);
    return xml === false ? null : parseXml(xml);
  }

  /**
   * Where a whole element links to, or null. Only a target outside the file, and
   * only what `isAllowedLink` allows: the file is untrusted, and a deck's `href`
   * ends up in a page. A jump inside the deck has no field to go in. Mirrors PHP
   * `PptxReader::link`.
   *
   * (A refused link would go on a future list of what a read left out.)
   */
  private link(node: XmlNode): string | null {
    const click = el(descendant(node, "cNvPr"), "hlinkClick");
    const rel = click ? this.currentSlideRels[attr(click, "id")] : undefined;
    if (!rel || !rel.external || !rel.type.endsWith("/hyperlink")) return null;
    return isAllowedLink(rel.raw, this.limits.maxLinkLength) ? rel.raw : null;
  }

  /** A shape's fill and outline. Mirrors PHP `PptxReader::shapePaint`. */
  private shapePaint(spPr: XmlNode | undefined): Record<string, Any> {
    const out: Record<string, Any> = {};
    const fill = fillColor(spPr);
    if (el(spPr, "noFill")) out.fill = "transparent";
    else if (fill !== null) out.fill = fill;

    const ln = el(spPr, "ln");
    const stroke = color(el(ln, "solidFill"));
    if (el(ln, "noFill")) {
      out.stroke = "transparent";
    } else if (stroke !== null) {
      out.stroke = stroke;
      const w = number(ln, "w");
      if (w !== null) out.strokeWidth = fromEmu(w);
      if (!["", "solid"].includes(attr(el(ln, "prstDash"), "val"))) out.dashed = true;
    }
    return out;
  }

  private readSlideSize(): void {
    this.slideWidthEmu = Emu.DEFAULT_SLIDE_WIDTH;
    this.slideHeightEmu = Emu.DEFAULT_SLIDE_HEIGHT;

    const xml = this.readablePart("ppt/presentation.xml");
    if (xml === false) return;
    const tag = rawTag(xml, "p:sldSz");
    if (tag === null) return;

    const cx = /\bcx="(\d+)"/.exec(tag);
    if (cx && parseInt(cx[1]!, 10) > 0) this.slideWidthEmu = parseInt(cx[1]!, 10);
    const cy = /\bcy="(\d+)"/.exec(tag);
    if (cy && parseInt(cy[1]!, 10) > 0) this.slideHeightEmu = parseInt(cy[1]!, 10);
  }

  private fracX(emu: number): number {
    return Emu.toFracX(emu, this.slideWidthEmu);
  }

  private fracY(emu: number): number {
    return Emu.toFracY(emu, this.slideHeightEmu);
  }

  /**
   * The typefaces the file embeds and which of the four variants each carries.
   *
   * Names and variants only, never the font bytes: a reader's output is a deck,
   * and a deck is agent-facing JSON that has no business holding licensed
   * binaries.
   */
  private readEmbeddedFonts(): { typeface: string; variants: string[] }[] {
    const xml = this.readablePart("ppt/presentation.xml");
    if (xml === false) return [];
    const list = rawBetween(xml, "<p:embeddedFontLst>", "</p:embeddedFontLst>")[0] ?? "";

    const fonts: { typeface: string; variants: string[] }[] = [];
    for (const entry of rawBetween(list, "<p:embeddedFont>", "</p:embeddedFont>")) {
      const face = rawAttribute(entry, "p:font", "typeface");
      if (face === null) continue;
      const variants = [...entry.matchAll(/<p:(regular|bold|italic|boldItalic)\b/g)].map((m) => m[1]!);
      fonts.push({ typeface: decodeXmlAttr(face), variants });
    }

    return fonts;
  }

  /** A part's relationships by rId, their targets resolved from its folder. */
  private parseRels(relsXml: string, folder: string): Record<string, Rel> {
    if (relsXml === "") {
      return {};
    }
    const root = parseXml(relsXml);
    if (!root) {
      return {};
    }

    const rels: Record<string, Rel> = Object.create(null);
    for (const r of descendants(root, "Relationship")) {
      const id = at(r, "Id") ?? "";
      const type = at(r, "Type") ?? "";
      const target = at(r, "Target") ?? "";
      const resolved = this.resolveRelTarget(folder, target);
      rels[id] = { type, target: resolved, raw: target, external: at(r, "TargetMode") === "External" };
    }

    return rels;
  }

  private resolveRelTarget(baseDir: string, target: string): string {
    if (target.startsWith("/")) {
      return target.replace(/^\/+/, "");
    }
    const stack = baseDir.split("/");
    for (const segment of target.split("/")) {
      if (segment === "..") {
        stack.pop();
      } else if (segment !== "." && segment !== "") {
        stack.push(segment);
      }
    }
    return stack.join("/");
  }

  /**
   * The parts of the slides, in the order the deck shows them. One it does not
   * list is not shown, and one listed twice is one slide. A file that lists none
   * has them in the order its relationships name them.
   */
  private slideParts(relsXml: string): string[] {
    const rels = new Map(Object.entries(this.parseRels(relsXml, "ppt")).filter(([, rel]) => rel.type.endsWith("/slide")));
    const xml = this.getPart("ppt/presentation.xml");
    const list = el(xml === false ? undefined : parseXml(xml), "sldIdLst");
    const listed = els(list, "sldId").map((slide) => rels.get(attr(slide, ":id"))?.target);
    const parts = listed.length > 0 ? listed : [...rels.values()].map((rel) => rel.target);
    return [...new Set(parts.filter((part): part is string => part !== undefined))];
  }

  /** A Dublin Core property of the package, or null when it is not stated. */
  private readCoreText(name: string): string | null {
    const xml = this.getPart("docProps/core.xml");
    if (xml === false) {
      return null;
    }
    const root = parseXml(xml);
    if (!root) {
      return null;
    }
    const property = descendant(root, name);
    if (property) {
      return deepText(property);
    }
    return null;
  }

  private readNotesFor(slideRelsXml: string, folder: string): string | null {
    if (slideRelsXml === "") {
      return null;
    }
    const root = parseXml(slideRelsXml);
    if (!root) {
      return null;
    }
    for (const r of descendants(root, "Relationship")) {
      if ((at(r, "Type") ?? "").endsWith("/notesSlide")) {
        const target = this.resolveRelTarget(folder, at(r, "Target") ?? "");
        // Charge each reference even when its parsed content is already known.
        const notesXml = this.getPart(target, true);
        if (notesXml === false) {
          return null;
        }
        return once(this.notesParts, target, () => this.parseNotesText(notesXml));
      }
    }
    return null;
  }

  /**
   * The words of a notes page, a line for each of its paragraphs and breaks. Its
   * number, header, footer and date belong to the page, not to the notes.
   */
  private parseNotesText(xml: string): string {
    const root = parseXml(xml);
    const page = root ? descendants(root, "sp") : [];
    return page
      .filter((sp) => !["sldNum", "hdr", "ftr", "dt"].includes(attr(el(el(el(sp, "nvSpPr"), "nvPr"), "ph"), "type")))
      .map((sp) => bodyText(el(sp, "txBody")))
      .filter((words) => words !== "")
      .join("\n");
  }

  private parseSlide(xml: string, id: string, notes: string | null): Record<string, Any> {
    const slide: Record<string, Any> = {
      id,
      layout: "blank",
      elements: [],
    };
    if (notes !== null && notes !== "") {
      slide.notes = notes;
    }

    const root = parseXml(xml);
    if (!root) {
      return slide;
    }

    // Colours and lengths are made plain first, in the parsed slide itself, so
    // nothing below has to know what a theme or a slide's width is.
    const own = mapOverride(root);
    if (own) this.currentColors.map = colorMap(own);
    this.currentColors.theme.resolve(root, this.currentColors.map);
    scaleLengths(root, this.slideWidthEmu);

    const bg = this.parseBackground(root);
    if (bg !== null) {
      slide.background = bg;
    }

    this.groups = [];
    const tree = el(el(root, "cSld"), "spTree");
    if (tree) {
      slide.elements = withAnimations(this.readTree(tree), root, this.limits.maxAnimationDepth);
    }
    const transition = readTransition(root);
    if (transition !== null) {
      slide.transition = transition;
    }

    return slide;
  }

  /**
   * The elements of a shape tree, in the order the file lists them, which is the
   * order they are painted in: the first is at the back. All the kinds are walked
   * together; reading one kind after another put every picture on top of every
   * shape. Mirrors PHP `PptxReader::readTree`.
   *
   * A group's members are read in its place. Where the file offers alternatives,
   * the first one that gives an element is used and the rest are not, because
   * they are the same thing drawn again.
   *
   * Passed over: connectors, ink, and groups nested deeper than `maxGroupDepth`.
   */
  private readTree(tree: XmlNode): Record<string, Any>[] {
    const elements: Record<string, Any>[] = [];
    for (const node of tree.children) {
      if (node.name === "grpSp") {
        if (this.groups.length < this.limits.maxGroupDepth) {
          this.groups.push(groupSpace(node));
          for (const element of this.readTree(node)) elements.push(element);
          this.groups.pop();
        }
      } else if (node.name === "AlternateContent") {
        for (const branch of node.children) {
          if (branch.name !== "Choice" && branch.name !== "Fallback") continue;
          const read = this.readTree(branch);
          if (read.length > 0) {
            for (const element of read) elements.push(element);
            break;
          }
        }
      } else {
        const element =
          node.name === "sp"
            ? this.parseShape(node)
            : node.name === "pic"
              ? this.parsePic(node)
              : node.name === "graphicFrame"
                ? this.parseGraphicFrame(node)
                : null;
        if (element !== null) {
          const href = this.link(node);
          if (href !== null) element.href = href;
          element[SHAPE_ID] = at(descendant(node, "cNvPr"), "id") ?? "";
          element[PARAGRAPHS] = el(node, "txBody")?.children.filter((c) => c.name === "p").length ?? 0;
          elements.push(element);
        }
      }
    }
    return elements;
  }

  /**
   * An element's box on the slide, with every group around it applied, or null
   * when the element does not state one (it inherits it from a layout).
   */
  private boxOf(xfrm: XmlNode | undefined): Box | null {
    const offset = el(xfrm, "off");
    const extent = el(xfrm, "ext");
    if (!offset || !extent) {
      return null;
    }
    return placeInGroups(
      { x: intAt(offset, "x"), y: intAt(offset, "y"), cx: intAt(extent, "cx"), cy: intAt(extent, "cy"), rot: angle(xfrm) },
      this.groups,
    );
  }

  private geometry(box: Box): { x: number; y: number; w: number; h: number; rotation?: number } {
    return {
      x: this.fracX(box.x),
      y: this.fracY(box.y),
      w: this.fracX(box.cx),
      h: this.fracY(box.cy),
      ...(box.rot !== 0 ? { rotation: simplest(box.rot, 60000, 5, (deg) => phpRound(deg * 60000), box.rot) } : {}),
    };
  }

  private parseBackground(root: XmlNode): Record<string, Any> | null {
    // //p:bg/p:bgPr → first bgPr that is a child of a bg.
    let bgPr: XmlNode | undefined;
    for (const bg of descendants(root, "bg")) {
      const inner = el(bg, "bgPr");
      if (inner) {
        bgPr = inner;
        break;
      }
    }
    if (!bgPr) {
      return null;
    }

    // Solid fill
    const solid = color(el(bgPr, "solidFill"));
    if (solid !== null) {
      return { color: solid };
    }

    // Gradient fill
    const grad = descendant(bgPr, "gradFill");
    if (grad) {
      const css = this.gradFillToCss(grad);
      if (css !== null) {
        return { gradient: css };
      }
    }

    // Image (blipFill)
    const blipFill = descendant(bgPr, "blipFill");
    const blip = blipFill ? descendant(blipFill, "blip") : undefined;
    if (blip) {
      const rid = at(blip, "embed") ?? "";
      if (rid !== "" && this.currentSlideRels[rid] !== undefined) {
        const dataUri = this.readMediaAsDataUri(this.currentSlideRels[rid]!.target);
        if (dataUri !== null) {
          return { image: dataUri };
        }
      }
    }

    return null;
  }

  private gradFillToCss(grad: XmlNode): string | null {
    const stops = descendants(grad, "gs");
    if (stops.length === 0) {
      return null;
    }

    const stopStrings: string[] = [];
    for (const stop of stops) {
      const color = descendant(stop, "srgbClr");
      if (!color) {
        continue;
      }
      const hex = at(color, "val") ?? "";
      if (hex === "") {
        continue;
      }
      stopStrings.push("#" + hex.toLowerCase() + " " + thousandths(intAt(stop, "pos")) + "%");
    }
    if (stopStrings.length === 0) {
      return null;
    }

    const lin = descendant(grad, "lin");
    let direction = "180"; // CSS default: top to bottom
    if (lin) {
      // 60000ths from east; a quarter turn makes it from north.
      const ang = (((angle(lin, "ang") + 5400000) % 21600000) + 21600000) % 21600000;
      direction = thousandths(Math.trunc((ang + 30) / 60));
    }

    return "linear-gradient(" + direction + "deg, " + stopStrings.join(", ") + ")";
  }

  private readMediaAsDataUri(archivePath: string): string | null {
    const known = this.mediaParts.get(archivePath);
    if (known !== undefined) return known;
    const part = this.zip?.raw(archivePath);
    if (part == null) {
      this.mediaParts.set(archivePath, null);
      return null;
    }
    const mime = this.guessMimeFromArchivePath(archivePath);
    const value = "data:" + mime + ";base64," + base64Encode(part);
    this.mediaParts.set(archivePath, value);
    return value;
  }

  private guessMimeFromArchivePath(path: string): string {
    switch (extension(path)) {
      case "png":
        return "image/png";
      case "jpg":
      case "jpeg":
        return "image/jpeg";
      case "gif":
        return "image/gif";
      case "svg":
        return "image/svg+xml";
      case "webp":
        return "image/webp";
      default:
        return "application/octet-stream";
    }
  }

  private parseShape(sp: XmlNode): Record<string, Any> | null {
    const box = this.boxOf(descendant(sp, "xfrm"));
    if (box === null) {
      return null;
    }

    const cNvPr = descendant(sp, "cNvPr");
    const base: Record<string, Any> = {
      id: (at(cNvPr, "name") ?? "") || this.nextFallbackId(),
      ...this.geometry(box),
    };

    const spPr = el(sp, "spPr");
    const body = el(sp, "txBody");
    const nvSpPr = el(sp, "nvSpPr");
    const isTextBox = ["1", "true"].includes(attr(el(nvSpPr, "cNvSpPr"), "txBox"));
    // The box as the writer will write it, on its 10 inch slide: a corner radius
    // and an accent bar are shares of these.
    const width = Emu.fromFracX(base.w);
    const height = Emu.fromFracY(base.h, this.writtenHeight());

    const code = isTextBox ? readCode(sp, spPr, body, this.monoTypeface, this.budget, this.limits) : null;
    if (code !== null) {
      return { ...base, type: "code", ...code };
    }

    const kind = SHAPES.get(attr(el(spPr, "prstGeom"), "prst"));
    const paint = this.shapePaint(spPr);
    const radius = boxRadius(spPr, width, height);
    // A fill that cannot be read is none: without one the writer would add its own tint.
    const shape = kind === undefined ? null : { type: "shape", shape: kind, fill: "transparent", ...paint, ...(radius !== null ? { radius } : {}) };

    const text = readText(body, this.monoTypeface);
    if (text === null || (text.empty && !isTextBox)) {
      return shape === null ? null : { ...base, ...shape };
    }
    const words = { content: text.content, format: text.format };

    // A shape with a label, when the file states all of the shape: that it is not
    // a text box, its outline and its paint. One that takes its paint from the
    // theme, or has none, or fills a placeholder, reads as its words.
    if (
      shape !== null &&
      !isTextBox &&
      paint.fill !== undefined &&
      paint.stroke !== undefined &&
      !(paint.fill === "transparent" && paint.stroke === "transparent") &&
      ((kind !== "rect" && kind !== "rounded-rect") || !el(sp, "style")) &&
      !el(el(nvSpPr, "nvPr"), "ph")
    ) {
      const padding = boxPadding(el(body, "bodyPr"));
      return {
        ...base,
        ...shape,
        ...words,
        // A label is centred unless it says otherwise, so it always says.
        style: { align: "left", verticalAlign: "top", ...text.style, ...(padding !== null ? { padding } : {}) },
      };
    }

    const style = { ...text.style, ...boxStyle(spPr, el(body, "bodyPr"), width, height) };
    return { ...base, type: "text", ...words, ...(Object.keys(style).length > 0 ? { style } : {}) };
  }

  /** The height the writer gives a slide of this one's proportions. */
  private writtenHeight(): number {
    return DesignUnits.slideHeightEmu({ aspectRatio: this.slideWidthEmu / this.slideHeightEmu });
  }

  private parsePic(pic: XmlNode): Record<string, Any> | null {
    const box = this.boxOf(descendant(pic, "xfrm"));
    if (box === null) {
      return null;
    }

    let src = "";
    let size: [number, number] | null = null;
    const blip = descendant(pic, "blip");
    if (blip) {
      const rid = at(blip, "embed") ?? "";
      if (rid !== "" && this.currentSlideRels[rid] !== undefined) {
        const target = this.currentSlideRels[rid]!.target;
        const dataUri = this.readMediaAsDataUri(target);
        if (dataUri !== null) {
          src = dataUri;
          size = imageSize(this.parts[target]!);
        }
      }
    }
    const alt = at(el(el(pic, "nvPicPr"), "cNvPr"), "descr") ?? "";

    const cNvPr = descendant(pic, "cNvPr");

    return {
      id: (at(cNvPr, "name") ?? "") || this.nextFallbackId(),
      type: "image",
      ...this.geometry(box),
      src,
      ...pictureFit(el(el(pic, "blipFill"), "srcRect"), box, size),
      ...(alt !== "" ? { alt } : {}),
    };
  }

  private parseGraphicFrame(gf: XmlNode): Record<string, Any> | null {
    const box = this.boxOf(descendant(gf, "xfrm"));
    if (box === null) {
      return null;
    }

    const tbl = descendant(gf, "tbl");
    if (!tbl) {
      return this.parseChartFrame(gf, box);
    }

    const table = readTable(tbl);
    if (table === null) {
      return null;
    }

    const cNvPr = descendant(gf, "cNvPr");

    return {
      id: (at(cNvPr, "name") ?? "") || this.nextFallbackId("imported-table-"),
      type: "table",
      ...this.geometry(box),
      ...table,
    };
  }

  /**
   * A native chart, back as the ECharts option that writes it. Mirrors PHP
   * `PptxReader::parseChartFrame` step for step.
   */
  private parseChartFrame(gf: XmlNode, box: Box): Record<string, Any> | null {
    const ref = descendant(gf, "chart");
    const rid = ref ? (at(ref, "id") ?? "") : "";
    const target = this.currentSlideRels[rid]?.target;
    const xml = target !== undefined ? this.getPart(target, true) : false;
    const pristine = xml === false || target === undefined ? null : once(this.chartParts, target, () => parseXml(xml));
    const root = pristine ? copyTree(pristine) : null;
    if (!root) {
      return null;
    }

    const own = el(root, "clrMapOvr");
    this.currentColors.theme.resolve(root, own ? colorMap(own) : this.currentColors.map);

    const chartEl = root.name === "chart" ? root : descendant(root, "chart");
    const plotArea = descendant(root, "plotArea");
    let plot: XmlNode | undefined;
    let tag = "";
    for (const candidate of ["barChart", "lineChart", "areaChart", "pieChart", "scatterChart"]) {
      plot = el(plotArea, candidate);
      if (plot) {
        tag = candidate;
        break;
      }
    }
    if (!plot) {
      return null;
    }
    const type = tag === "barChart" ? "bar" : tag === "pieChart" ? "pie" : tag === "scatterChart" ? "scatter" : "line";

    let categories: string[] = [];
    const categorySizes = new Map<number, number>();
    const series: Any[] = [];
    const palette: string[] = [];
    for (const ser of els(plot, "ser")) {
      if (categories.length === 0 && type !== "scatter") {
        categories = chartPoints(ser, "cat", this.budget);
      }
      const one: Any = { type };
      const name = descendant(el(ser, "tx"), "v");
      if (name) {
        one.name = deepText(name);
      }
      const spPr = el(ser, "spPr");
      const lineColor = el(el(el(spPr, "ln"), "solidFill"), "srgbClr");
      const fillColor = el(el(spPr, "solidFill"), "srgbClr");
      const colorNode =
        tag === "lineChart" || tag === "areaChart"
          ? (fillColor ?? lineColor)
          : tag === "pieChart"
            ? undefined
            : tag === "scatterChart"
              ? el(el(el(el(ser, "marker"), "spPr"), "solidFill"), "srgbClr")
              : fillColor;
      const colorVal = attr(colorNode, "val").toUpperCase();
      if (/^[0-9A-F]{6}$/.test(colorVal)) {
        // A scatter's colours are the option's palette, not the series'.
        if (type === "scatter") palette.push("#" + colorVal);
        else one.itemStyle = { color: "#" + colorVal };
      }
      if (tag === "areaChart") {
        one.areaStyle = {};
      }
      if (at(el(ser, "smooth"), "val") === "1") {
        one.smooth = true;
      }
      if (at(el(el(ser, "dLbls"), "showVal"), "val") === "1") {
        one.label = { show: true };
      }

      let data: Any[];
      if (type === "scatter") {
        const xs = chartPoints(ser, "xVal", this.budget);
        const ys = chartPoints(ser, "yVal", this.budget);
        data = xs.map((x, i) => [phpFloat(x), phpFloat(ys[i] ?? "0")]);
      } else {
        const pointColors = new Map<number, string>();
        for (const dPt of els(ser, "dPt")) {
          const idx = at(el(dPt, "idx"), "val") ?? "";
          const clr = (at(descendant(dPt, "srgbClr"), "val") ?? "").toUpperCase();
          if (/^[0-9]+$/.test(idx) && /^[0-9A-F]{6}$/.test(clr)) {
            pointColors.set(parseInt(idx, 10), "#" + clr);
          }
        }
        const values = chartPoints(ser, "val", this.budget);
        if (type === "pie") {
          const utf8 = new TextEncoder();
          let needed = 0;
          for (let i = 0; i < values.length; i++) {
            let size = categorySizes.get(i);
            if (size === undefined) categorySizes.set(i, size = utf8.encode(categories[i] ?? "").length);
            needed += size;
          }
          const cat = el(ser, "cat"), stored = cat ? utf8.encode(deepText(cat)).length : 0;
          this.zip?.repeatBytes(Math.max(0, needed - stored));
        }
        data = values.map((v, i) => {
          const value = phpFloat(v);
          const own = pointColors.get(i);
          if (type === "pie") {
            const point: Any = { name: categories[i] ?? "", value };
            if (own !== undefined) point.itemStyle = { color: own };
            return point;
          }
          return own !== undefined ? { value, itemStyle: { color: own } } : value;
        });
      }
      one.data = data;
      series.push(one);
    }
    if (series.length === 0) {
      return null;
    }

    const option: Any = {};
    const titleEl = el(chartEl, "title");
    const title = titleEl ? descendants(titleEl, "t").map((t) => deepText(t)).join("") : "";
    if (title !== "") {
      option.title = { text: title };
    }
    if (el(chartEl, "legend")) {
      option.legend = {};
    }
    if (type === "scatter") {
      option.xAxis = { type: "value" };
      option.yAxis = { type: "value" };
    } else if (type !== "pie") {
      option.xAxis = { type: "category", data: categories };
      option.yAxis = { type: "value" };
    }
    option.series = series;
    if (palette.length > 0 && palette.length === series.length) {
      option.color = palette;
    }

    const cNvPr = descendant(gf, "cNvPr");
    return {
      id: (at(cNvPr, "name") ?? "") || this.nextFallbackId("imported-chart-"),
      type: "chart",
      ...this.geometry(box),
      option,
    };
  }

}

// ─── Module helpers ──────────────────────────────────────────────────────

/**
 * How a picture sits in its box, read from the crop and the proportions, because
 * the file states neither word. Mirrors PHP `PptxReader::pictureFit`.
 *
 *   - a crop the writer would make for `cover` is `cover`
 *   - any other crop is stated as `crop`, on a `fill`
 *   - no crop, in a box with the picture's own proportions: `contain`
 *   - no crop, in any other box: stretched, so `fill`
 *
 * A picture whose size cannot be read reads as `fill`, which is what the file
 * does with it. A crop that reaches outside the picture (PowerPoint's way of
 * leaving a margin) or leaves nothing of it has no equivalent here and reads as
 * `contain`, without a crop.
 */
function pictureFit(srcRect: XmlNode | undefined, box: Box, size: [number, number] | null): Record<string, Any> {
  const inset = { l: 0, t: 0, r: 0, b: 0 };
  for (const side of ["l", "t", "r", "b"] as const) {
    const value = at(srcRect, side) ?? "0";
    if (!/^[0-9]{1,6}$/.test(value)) return { fit: "contain" };
    inset[side] = parseInt(value, 10);
  }
  const boxW = Math.max(1, box.cx);
  const boxH = Math.max(1, box.cy);
  if (at(srcRect, "l") !== undefined && size !== null) {
    const cover = coverRect(boxW, boxH, ...size);
    if (cover.l === inset.l && cover.t === inset.t && cover.r === inset.r && cover.b === inset.b) return { fit: "cover" };
  }
  if (inset.l + inset.t + inset.r + inset.b === 0) {
    return { fit: size !== null && sameShape(boxW, boxH, ...size) ? "contain" : "fill" };
  }
  const w = 100000 - inset.l - inset.r;
  const h = 100000 - inset.t - inset.b;
  return w > 0 && h > 0
    ? { fit: "fill", crop: { x: inset.l / 100000, y: inset.t / 100000, w: w / 100000, h: h / 100000 } }
    : { fit: "contain" };
}

interface SlideColors {
  theme: ThemeColors;
  map: ReadonlyMap<string, string>;
}

/** The colour map a slide or a layout has in place of its master's. */
function mapOverride(part: XmlNode | null): XmlNode | undefined {
  return el(el(part ?? undefined, "clrMapOvr"), "overrideClrMapping");
}

/** The first part of this type among `rels`, or null. */
function related(rels: Record<string, Rel>, type: string): string | null {
  return Object.values(rels).find((r) => r.type.endsWith(type))?.target ?? null;
}

/** The elements with their entrance animations, and without the shape ids the timing tree names them by. */
function withAnimations(elements: Record<string, Any>[], slide: XmlNode, maxDepth: number): Record<string, Any>[] {
  const shapes = elements.map((element) => {
    const spid = element[SHAPE_ID] as string;
    const paragraphs = element.type === "text" ? (element[PARAGRAPHS] as number) : null;
    delete element[SHAPE_ID];
    delete element[PARAGRAPHS];
    return { spid, paragraphs };
  });
  for (const [i, animation] of readAnimations(slide, shapes, maxDepth)) elements[i]!.animation = animation;
  return elements;
}

/** PHP `(int)` of an attribute: junk is 0. */
function intAt(node: XmlNode | undefined, name: string): number {
  return parseInt(at(node, name) ?? "0", 10) || 0;
}

/** An `<a:xfrm>`'s rotation in 60000ths of a degree; 0 when absent or not an angle. */
function angle(xfrm: XmlNode | undefined, name = "rot"): number {
  return number(xfrm, name, true) ?? 0;
}

/** 12500 as "12.5": printed from the integer, so the three engines print the same digits. */
function thousandths(value: number): string {
  const v = Math.max(0, value);
  const fraction = String(v % 1000).padStart(3, "0").replace(/0+$/, "");
  return Math.trunc(v / 1000) + (fraction === "" ? "" : "." + fraction);
}

/** A group's box and the space its members are written in. One that states neither changes nothing. */
function groupSpace(group: XmlNode): GroupSpace {
  const xfrm = el(el(group, "grpSpPr"), "xfrm");
  const [off, ext, chOff, chExt] = [el(xfrm, "off"), el(xfrm, "ext"), el(xfrm, "chOff"), el(xfrm, "chExt")];
  const on = (name: string): boolean => ["1", "true"].includes(at(xfrm, name) ?? "");
  return {
    x: intAt(off, "x"),
    y: intAt(off, "y"),
    cx: intAt(ext, "cx"),
    cy: intAt(ext, "cy"),
    chX: intAt(chOff, "x"),
    chY: intAt(chOff, "y"),
    chCx: intAt(chExt, "cx"),
    chCy: intAt(chExt, "cy"),
    rot: angle(xfrm),
    flipH: on("flipH"),
    flipV: on("flipV"),
  };
}

/**
 * A series' cached points under its `host` child (cat, val, xVal, yVal), in
 * index order; an index with no point is "". The count is the file's own claim, so
 * only so many are filled in on its word. Mirrors PHP `chartPoints`.
 */
function chartPoints(ser: XmlNode, host: string, budget: { points: number }): string[] {
  const h = el(ser, host);
  const points = descendants(h, "pt");
  const count = Math.max(0, Math.min(intAt(descendant(h, "ptCount"), "val"), points.length + budget.points));
  budget.points -= Math.max(0, count - points.length);
  const out: string[] = new Array(count).fill("");
  for (const pt of points) {
    const idx = parseInt(at(pt, "idx") ?? "0", 10) || 0;
    if (idx >= 0 && idx < count) {
      const v = el(pt, "v");
      out[idx] = v ? deepText(v) : "";
    }
  }
  return out;
}

/** PHP `(float)` of a numeric cache string; "" is 0. */
function phpFloat(v: string): number {
  const n = Number(v);
  return v.trim() === "" || Number.isNaN(n) ? 0 : n;
}

/** A colour slot's sRGB value (or a system colour's last-known one), upper-case, or null. */
function schemeHex(slot: XmlNode): string | null {
  const srgb = el(slot, "srgbClr");
  const sys = el(slot, "sysClr");
  const val = (srgb ? at(srgb, "val") ?? "" : sys ? at(sys, "lastClr") ?? "" : "").toUpperCase();
  return /^[0-9A-F]{6}$/.test(val) ? val : null;
}

/** An attribute value's XML entities, as PHP's `html_entity_decode(..., ENT_QUOTES | ENT_XML1)` reads them. */
function decodeXmlAttr(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
