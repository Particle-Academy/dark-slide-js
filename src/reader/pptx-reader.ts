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

import { Emu } from "../helpers/emu";
import { coverRect, imageSize, sameShape } from "../helpers/image-fit";
import { readAnimations, readTransition } from "./slide-motion";
import { placeInGroups, type Box, type GroupSpace } from "./group-placement";
import { decodePart, parseXml, partIsRefused, el, els, at, type XmlNode } from "./xml";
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

/** Concatenated text of a node and all descendants. */
function deepText(node: XmlNode): string {
  let s = node.text;
  for (const child of node.children) s += deepText(child);
  return s;
}

/** Holds an element's id in the file until its slide has been read; never returned. */
const SHAPE_ID = "#shape";

/** Groups inside groups past this depth are passed over. */
const MAX_GROUP_DEPTH = 32;

export class PptxReader {
  /** The groups around the element being read, outermost first. */
  private groups: GroupSpace[] = [];

  private currentSlideRels: Record<string, { type: string; target: string }> = {};

  /**
   * The mono typeface this deck was written with, read back from the theme's
   * `<a:extLst>`. Empty when the package does not record one — anything not
   * written by a current DarkSlide — in which case the name sniff below is the
   * only signal available.
   */
  private monoTypeface = "";
  private parts: Record<string, Uint8Array> = {};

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
   * from: its position in the file, as `imported-<slide>-<nth>`. Callers reach
   * it through `??`, which does not evaluate it unless the name is genuinely
   * absent, so the numbering stays tied to the file rather than to how many
   * elements were parsed.
   */
  private nextFallbackId(prefix = "imported-"): string {
    this.slideFallbackIds++;

    return prefix + this.slideNumber + "-" + this.slideFallbackIds;
  }

  /** Read a PPTX file's bytes into a Deck schema object. */
  read(bytes: Uint8Array): Record<string, unknown> {
    return this.fromBytes(bytes);
  }

  fromBytes(bytes: Uint8Array): Record<string, unknown> {
    // Everything this read returns is derived from these bytes, here or below.
    // The counters start over on every call because one reader instance may be
    // handed a second file.
    this.slideNumber = 0;
    this.slideFallbackIds = 0;

    const zip = SourceArchive.open(bytes);
    // Classified first: a .potm or a cross-family declaration is refused before
    // any part is parsed.
    const kind = sourceKind(zip);
    const parts: Record<string, Uint8Array> = Object.create(null);
    for (const name of zip.names()) parts[name] = zip.read(name)!;
    this.parts = parts;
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

    const m = /<ds:monoFont[^>]*typeface="([^"]*)"/.exec(xml);
    return m
      ? m[1]!
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&")
      : "";
  }

  private getPart(name: string): string | false {
    const p = this.parts[name];
    return p === undefined ? false : decodePart(p);
  }

  /** A part read with patterns rather than parsed, which the gate still has to pass. */
  private readablePart(name: string): string | false {
    const p = this.parts[name];
    return p === undefined || partIsRefused(p) ? false : UTF8.decode(p);
  }

  private extract(): Record<string, unknown> {
    const deck: Record<string, Any> = {
      // Filled in by fromBytes() once the deck is complete — the digest is over
      // the content, so it cannot exist before the content does. Declared first
      // so the returned key order is unchanged.
      id: "",
      title: this.readCoreTitle() ?? "Imported",
      theme: { name: "imported" },
      slides: [],
    };

    this.monoTypeface = this.readMonoTypeface();
    Object.assign(deck.theme, this.readTheme());
    this.readSlideSize();
    // 16:9 at 10in is the default and says nothing; any other shape is part of
    // the deck and comes back as its aspect ratio.
    if (this.slideWidthEmu !== Emu.DEFAULT_SLIDE_WIDTH || this.slideHeightEmu !== Emu.DEFAULT_SLIDE_HEIGHT) {
      // A JS number is always a double. PHP casts explicitly, because its
      // `int / int` is an int when it divides exactly (a 2:1 slide read back as 2).
      deck.theme.aspectRatio = this.slideWidthEmu / this.slideHeightEmu;
    }

    const presentationRels = this.getPart("ppt/_rels/presentation.xml.rels");
    if (presentationRels === false) {
      return deck;
    }
    const slideTargets = this.extractSlideTargets(presentationRels);

    slideTargets.forEach((slideTarget, i) => {
      const slideXml = this.getPart("ppt/" + slideTarget);
      if (slideXml === false) {
        return;
      }
      const slideRels =
        this.getPart("ppt/" + dirname(slideTarget) + "/_rels/" + basename(slideTarget) + ".rels") || "";
      const notes = this.readNotesFor(slideRels);
      this.currentSlideRels = this.parseSlideRels(slideRels, slideTarget);
      this.slideNumber = i + 1;
      this.slideFallbackIds = 0;

      const slide = this.parseSlide(slideXml, "imported-slide-" + (i + 1), notes);
      deck.slides.push(slide);
    });

    // Only when the file embeds any, so every other read is unchanged.
    const embeddedFonts = this.readEmbeddedFonts();
    if (embeddedFonts.length > 0) {
      deck.metadata = { embeddedFonts };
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

  /** A shape's fill and outline. Mirrors PHP `PptxReader::shapePaint`. */
  private shapePaint(sp: XmlNode): Record<string, Any> {
    const spPr = el(sp, "spPr");
    if (!spPr) {
      return {};
    }
    const out: Record<string, Any> = {};
    const solid = el(spPr, "solidFill");
    if (el(spPr, "noFill")) {
      out.fill = "transparent";
    } else if (solid) {
      const color = solidFillColor(solid);
      if (color !== null) out.fill = color;
    }

    const ln = el(spPr, "ln");
    if (ln) {
      const lnSolid = el(ln, "solidFill");
      const lnColor = lnSolid ? solidFillColor(lnSolid) : null;
      if (el(ln, "noFill")) {
        out.stroke = "transparent";
      } else if (lnColor !== null) {
        out.stroke = lnColor;
        const w = at(ln, "w") ?? "";
        if (/^[0-9]+$/.test(w)) {
          out.strokeWidth = pxFromEmu(parseInt(w, 10));
        }
        if (el(ln, "prstDash")) {
          out.dashed = true;
        }
      }
    }
    return out;
  }

  /** A text body's element-level style. Mirrors PHP `PptxReader::textStyle`. */
  private textStyle(tBody: XmlNode, runs: ParsedRun[]): Record<string, Any> {
    const style: Record<string, Any> = {};
    const first = runs.find((r) => r.text !== "" && !r.code);
    if (first && first.sz !== null) {
      style.fontSize = pxFromHundredths(first.sz);
    }
    const text = runs.filter((r) => r.text !== "");
    if (text.length > 0 && text.every((r) => r.b)) style.weight = 700;
    if (text.length > 0 && text.every((r) => r.i)) style.italic = true;
    if (text.length > 0 && text.every((r) => r.u)) style.underline = true;
    if (first && first.color !== null) style.color = first.color;
    if (first && first.font !== null) style.fontFamily = first.font;

    const algn = at(el(el(tBody, "p"), "pPr"), "algn") ?? "";
    const align = algn === "ctr" ? "center" : algn === "r" ? "right" : algn === "just" ? "justify" : null;
    if (align !== null) style.align = align;
    const anchor = at(el(tBody, "bodyPr"), "anchor") ?? "";
    const vertical = anchor === "ctr" ? "middle" : anchor === "b" ? "bottom" : null;
    if (vertical !== null) style.verticalAlign = vertical;

    return style;
  }

  private readSlideSize(): void {
    this.slideWidthEmu = Emu.DEFAULT_SLIDE_WIDTH;
    this.slideHeightEmu = Emu.DEFAULT_SLIDE_HEIGHT;

    const xml = this.readablePart("ppt/presentation.xml");
    if (xml === false) return;
    const tag = /<p:sldSz\b[^>]*>/.exec(xml);
    if (!tag) return;

    const cx = /\bcx="(\d+)"/.exec(tag[0]);
    if (cx && parseInt(cx[1]!, 10) > 0) this.slideWidthEmu = parseInt(cx[1]!, 10);
    const cy = /\bcy="(\d+)"/.exec(tag[0]);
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
    const list = /<p:embeddedFontLst>([\s\S]*?)<\/p:embeddedFontLst>/.exec(xml);
    if (!list) return [];

    const fonts: { typeface: string; variants: string[] }[] = [];
    for (const entry of list[1]!.matchAll(/<p:embeddedFont>([\s\S]*?)<\/p:embeddedFont>/g)) {
      const face = /<p:font\b[^>]*\btypeface="([^"]*)"/.exec(entry[1]!);
      if (!face) continue;
      const variants = [...entry[1]!.matchAll(/<p:(regular|bold|italic|boldItalic)\b/g)].map((m) => m[1]!);
      fonts.push({ typeface: decodeXmlAttr(face[1]!), variants });
    }

    return fonts;
  }

  private parseSlideRels(relsXml: string, slideTargetRelative: string): Record<string, { type: string; target: string }> {
    if (relsXml === "") {
      return {};
    }
    const root = parseXml(relsXml);
    if (!root) {
      return {};
    }

    const slideDirAbs = "ppt/" + dirname(slideTargetRelative);
    const rels: Record<string, { type: string; target: string }> = {};
    for (const r of descendants(root, "Relationship")) {
      const id = at(r, "Id") ?? "";
      const type = at(r, "Type") ?? "";
      const target = at(r, "Target") ?? "";
      const resolved = this.resolveRelTarget(slideDirAbs, target);
      rels[id] = { type, target: resolved };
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

  private extractSlideTargets(relsXml: string): string[] {
    const targets: string[] = [];
    const root = parseXml(relsXml);
    if (!root) {
      return [];
    }
    for (const r of descendants(root, "Relationship")) {
      const type = at(r, "Type") ?? "";
      if (type.endsWith("/slide")) {
        targets.push(at(r, "Target") ?? "");
      }
    }
    return targets;
  }

  private readCoreTitle(): string | null {
    const xml = this.getPart("docProps/core.xml");
    if (xml === false) {
      return null;
    }
    const root = parseXml(xml);
    if (!root) {
      return null;
    }
    const title = descendant(root, "title");
    if (title) {
      return deepText(title);
    }
    return null;
  }

  private readNotesFor(slideRelsXml: string): string | null {
    if (slideRelsXml === "") {
      return null;
    }
    const root = parseXml(slideRelsXml);
    if (!root) {
      return null;
    }
    for (const r of descendants(root, "Relationship")) {
      if ((at(r, "Type") ?? "").endsWith("/notesSlide")) {
        const target = at(r, "Target") ?? "";
        const notesXml = this.getPart("ppt/" + target.replace(/\.\.\//g, "").replace(/^\/+/, ""));
        if (notesXml === false) {
          return null;
        }
        return this.parseNotesText(notesXml);
      }
    }
    return null;
  }

  private parseNotesText(xml: string): string {
    const root = parseXml(xml);
    if (!root) {
      return "";
    }
    const parts: string[] = [];
    for (const t of descendants(root, "t")) {
      parts.push(deepText(t));
    }
    return parts.join("\n");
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

    const bg = this.parseBackground(root);
    if (bg !== null) {
      slide.background = bg;
    }

    this.groups = [];
    const tree = el(el(root, "cSld"), "spTree");
    if (tree) {
      slide.elements = withAnimations(this.readTree(tree), root);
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
   * Passed over: connectors, ink, and groups nested deeper than MAX_GROUP_DEPTH.
   */
  private readTree(tree: XmlNode): Record<string, Any>[] {
    const elements: Record<string, Any>[] = [];
    for (const node of tree.children) {
      if (node.name === "grpSp") {
        if (this.groups.length < MAX_GROUP_DEPTH) {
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
          element[SHAPE_ID] = at(descendant(node, "cNvPr"), "id") ?? "";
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

  private geometry(box: Box): { x: number; y: number; w: number; h: number } {
    return { x: this.fracX(box.x), y: this.fracY(box.y), w: this.fracX(box.cx), h: this.fracY(box.cy) };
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
    const solidFill = descendant(bgPr, "solidFill");
    const solid = solidFill ? descendant(solidFill, "srgbClr") : undefined;
    if (solid) {
      const hex = at(solid, "val") ?? "";
      if (hex !== "") {
        return { color: "#" + hex };
      }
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
      const pos = parseInt(at(stop, "pos") ?? "0", 10) || 0; // 0..100000
      const pct = round1(pos / 1000);
      const color = descendant(stop, "srgbClr");
      if (!color) {
        continue;
      }
      const hex = at(color, "val") ?? "";
      if (hex === "") {
        continue;
      }
      stopStrings.push("#" + hex.toLowerCase() + " " + numToStr(pct) + "%");
    }
    if (stopStrings.length === 0) {
      return null;
    }

    const lin = descendant(grad, "lin");
    let angle = 180;
    if (lin) {
      const pptxAng = parseInt(at(lin, "ang") ?? "0", 10) || 0;
      const deg = pptxAng / 60000 + 90;
      angle = Math.round((((deg % 360) + 360) % 360));
    }

    return "linear-gradient(" + angle + "deg, " + stopStrings.join(", ") + ")";
  }

  private readMediaAsDataUri(archivePath: string): string | null {
    const part = this.parts[archivePath];
    if (part === undefined) {
      return null;
    }
    const mime = this.guessMimeFromArchivePath(archivePath);
    return "data:" + mime + ";base64," + base64Encode(part);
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
      id: (cNvPr ? at(cNvPr, "name") : undefined) ?? this.nextFallbackId(),
      ...this.geometry(box),
    };

    const tBody = descendant(sp, "txBody");
    const paragraphMarkdown: string[] = [];
    let anyDecoration = false;
    const paragraphs: [boolean, ParsedRun[]][] = tBody ? descendants(tBody, "p").map((p) => this.paragraphRuns(p)) : [];
    // Bold / italic shared by EVERY text run of the element are its style, so
    // they carry no markers; decided over the element, as PHP does.
    const allRuns = paragraphs.flatMap(([, runs]) => runs);
    const textRuns = allRuns.filter((r) => r.text !== "");
    const allBold = textRuns.length > 0 && textRuns.every((r) => r.b);
    const allItalic = textRuns.length > 0 && textRuns.every((r) => r.i);
    for (const [isBullet, runs] of paragraphs) {
      const [md, decorated] = this.runsToMarkdown(isBullet, runs, allBold, allItalic);
      paragraphMarkdown.push(md);
      anyDecoration = anyDecoration || decorated;
    }

    const prstGeom = descendant(sp, "prstGeom");
    const prst = prstGeom ? at(prstGeom, "prst") ?? null : null;

    const hasText = paragraphMarkdown.some((t) => t !== "");
    if (hasText) {
      const element: Record<string, Any> = {
        ...base,
        type: "text",
        content: paragraphMarkdown.join("\n"),
        format: anyDecoration ? "markdown" : "plain",
      };
      const style = this.textStyle(tBody!, allRuns);
      if (Object.keys(style).length > 0) {
        element.style = style;
      }
      return element;
    }

    let shapeKind: string | null;
    switch (prst) {
      case "rect":
        shapeKind = "rect";
        break;
      case "roundRect":
        shapeKind = "rounded-rect";
        break;
      case "ellipse":
        shapeKind = "ellipse";
        break;
      case "triangle":
        shapeKind = "triangle";
        break;
      case "line":
        shapeKind = "line";
        break;
      case "rightArrow":
        shapeKind = "arrow";
        break;
      default:
        shapeKind = null;
    }
    if (shapeKind !== null) {
      return { ...base, type: "shape", shape: shapeKind, ...this.shapePaint(sp) };
    }

    return null;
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
      id: (cNvPr ? at(cNvPr, "name") : undefined) ?? this.nextFallbackId(),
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

    const rows = descendants(tbl, "tr");
    if (rows.length === 0) {
      return null;
    }

    // Whether row 0 is a header is DECLARED, not assumed. `a:tblPr/@firstRow`
    // is the only thing that says so, and header-less tables are ordinary now —
    // every metadataGrid and kpiBand is one. Assuming a header promoted a row
    // of DATA to column labels and dropped it from the rows, silently losing
    // content on the way back in.
    const tblPr = descendant(tbl, "tblPr");
    const hasHeader = tblPr !== undefined && (at(tblPr, "firstRow") ?? "0") === "1";

    // Column widths come from the grid, as fractions of the table, so a table
    // written with unequal columns reads back with them.
    const gridWidths = descendants(tbl, "gridCol").map((c) => parseInt(at(c, "w") ?? "0", 10) || 0);
    const gridTotal = gridWidths.reduce((a, b) => a + b, 0);

    const firstCells = descendants(rows[0]!, "tc");
    const columnCount = Math.max(firstCells.length, gridWidths.length);

    const columns: { key: string; label: string; width?: number }[] = [];
    for (let i = 0; i < columnCount; i++) {
      const column: { key: string; label: string; width?: number } = {
        key: "col" + (i + 1),
        label: hasHeader && firstCells[i] !== undefined ? this.cellText(firstCells[i]!) : "",
      };
      if (gridTotal > 0 && gridWidths[i] !== undefined) {
        column.width = gridWidths[i]! / gridTotal;
      }
      columns.push(column);
    }

    // Styling, read as the cell model that writes it. Mirrors PHP
    // PptxReader::parseGraphicFrame step for step.
    const bodyStart = hasHeader ? 1 : 0;
    const bodyStyles: CellLook[] = [];
    const oddFills: (string | null)[] = [];
    for (let r = bodyStart; r < rows.length; r++) {
      for (const tc of descendants(rows[r]!, "tc")) {
        const look = this.cellStyle(tc);
        bodyStyles.push(look);
        if ((r - bodyStart) % 2 === 1) oddFills.push(look.fill);
      }
    }
    const tableColor = modal(bodyStyles.map((s) => s.color));
    const tableSize = modal(bodyStyles.map((s) => s.fontSize));
    const stripeFill = modal(oddFills);
    const style: Record<string, Any> = { stripe: stripeFill === null ? false : { fill: stripeFill } };
    if (tableColor !== null) style.color = tableColor;
    if (tableSize !== null) style.fontSize = tableSize;
    if (hasHeader && firstCells[0] !== undefined) {
      const head = this.cellStyle(firstCells[0]);
      const header: Record<string, Any> = { fill: head.fill ?? "none", bold: head.bold };
      if (head.color !== null) header.color = head.color;
      if (head.fontSize !== null && head.fontSize !== tableSize) header.fontSize = head.fontSize;
      style.header = header;
    } else {
      style.header = false;
    }

    const bodyRows: Record<string, Any>[] = [];
    for (let r = bodyStart; r < rows.length; r++) {
      const rowCells = descendants(rows[r]!, "tc");
      const band = (r - bodyStart) % 2 === 1 ? stripeFill : null;
      const rowData: Record<string, Any> = {};
      columns.forEach((col, i) => {
        const cell = rowCells[i];
        if (cell === undefined) return;
        const s = this.cellStyle(cell);
        const own: Record<string, Any> = {};
        if (s.fill !== band) own.fill = s.fill ?? "none";
        if (s.color !== null && s.color !== tableColor) own.color = s.color;
        if (s.bold) own.bold = true;
        if (s.italic) own.italic = true;
        if (s.fontSize !== null && s.fontSize !== tableSize) own.fontSize = s.fontSize;
        if (s.align !== null) own.align = s.align;
        if (s.fontFamily !== null) own.fontFamily = s.fontFamily;
        rowData[col.key] = Object.keys(own).length === 0 ? s.text : { text: s.text, ...own };
      });
      bodyRows.push(rowData);
    }

    const cNvPr = descendant(gf, "cNvPr");

    return {
      id: (cNvPr ? at(cNvPr, "name") : undefined) ?? this.nextFallbackId("imported-table-"),
      type: "table",
      ...this.geometry(box),
      columns,
      rows: bodyRows,
      style,
    };
  }

  /** One table cell's text and look. Mirrors PHP `PptxReader::cellStyle`. */
  private cellStyle(tc: XmlNode): CellLook {
    const tcPr = el(tc, "tcPr");
    const fillSolid = el(tcPr, "solidFill");
    const fill = fillSolid ? solidFillColor(fillSolid) : null;
    let rPr: XmlNode | undefined;
    for (const r of descendants(tc, "r")) {
      rPr = el(r, "rPr");
      if (rPr) break;
    }
    rPr ??= descendant(tc, "endParaRPr");
    let color: string | null = null;
    let fontSize: number | null = null;
    let fontFamily: string | null = null;
    let bold = false;
    let italic = false;
    if (rPr) {
      const solid = el(rPr, "solidFill");
      color = solid ? solidFillColor(solid) : null;
      bold = (at(rPr, "b") ?? "0") === "1";
      italic = (at(rPr, "i") ?? "0") === "1";
      const sz = at(rPr, "sz") ?? "";
      fontSize = /^[0-9]+$/.test(sz) ? pxFromHundredths(parseInt(sz, 10)) : null;
      const face = at(el(rPr, "latin"), "typeface") ?? "";
      fontFamily = face !== "" ? face : null;
    }
    let pPr: XmlNode | undefined;
    for (const p of descendants(tc, "p")) {
      pPr = el(p, "pPr");
      if (pPr) break;
    }
    const algn = at(pPr, "algn") ?? "";
    const align = algn === "ctr" ? "center" : algn === "r" ? "right" : algn === "just" ? "justify" : null;
    return { text: this.cellText(tc), fill, color, bold, italic, fontSize, align, fontFamily };
  }

  /**
   * A native chart, back as the ECharts option that writes it. Mirrors PHP
   * `PptxReader::parseChartFrame` step for step.
   */
  private parseChartFrame(gf: XmlNode, box: Box): Record<string, Any> | null {
    const ref = descendant(gf, "chart");
    const rid = ref ? (at(ref, "id") ?? "") : "";
    const target = this.currentSlideRels[rid]?.target;
    const xml = target !== undefined ? this.getPart(target) : false;
    const root = xml === false ? null : parseXml(xml);
    if (!root) {
      return null;
    }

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
    const series: Any[] = [];
    for (const ser of els(plot, "ser")) {
      if (categories.length === 0 && type !== "scatter") {
        categories = chartPoints(ser, "cat");
      }
      const one: Any = { type };
      const name = descendant(el(ser, "tx"), "v");
      if (name) {
        one.name = deepText(name);
      }
      const colorNode =
        tag === "lineChart"
          ? el(el(el(el(ser, "spPr"), "ln"), "solidFill"), "srgbClr")
          : tag === "pieChart" || tag === "scatterChart"
            ? undefined
            : el(el(el(ser, "spPr"), "solidFill"), "srgbClr");
      const colorVal = (at(colorNode, "val") ?? "").toUpperCase();
      if (colorNode && /^[0-9A-F]{6}$/.test(colorVal)) {
        one.itemStyle = { color: "#" + colorVal };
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
        const xs = chartPoints(ser, "xVal");
        const ys = chartPoints(ser, "yVal");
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
        data = chartPoints(ser, "val").map((v, i) => {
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

    const cNvPr = descendant(gf, "cNvPr");
    return {
      id: (cNvPr ? at(cNvPr, "name") : undefined) ?? this.nextFallbackId("imported-chart-"),
      type: "chart",
      ...this.geometry(box),
      option,
    };
  }

  private cellText(cell: XmlNode): string {
    const segments: string[] = [];
    for (const t of descendants(cell, "t")) {
      segments.push(deepText(t));
    }
    return segments.join("");
  }

  /** A paragraph's bullet flag and runs. Mirrors PHP `PptxReader::paragraphRuns`. */
  private paragraphRuns(p: XmlNode): [boolean, ParsedRun[]] {
    // Bullet?
    const pPr = descendant(p, "pPr");
    const bu = pPr ? descendant(pPr, "buChar") : undefined;
    const isBullet = bu !== undefined;

    const parsed: ParsedRun[] = [];
    for (const r of descendants(p, "r")) {
      const rPr = el(r, "rPr");
      const tNode = el(r, "t");
      const text = tNode ? deepText(tNode) : "";
      let b = false;
      let i = false;
      let u = false;
      let code = false;
      let sz: number | null = null;
      let color: string | null = null;
      let font: string | null = null;
      if (rPr) {
        b = (at(rPr, "b") ?? "0") === "1";
        i = (at(rPr, "i") ?? "0") === "1";
        u = (at(rPr, "u") ?? "none") !== "none";
        const szAttr = at(rPr, "sz") ?? "";
        sz = /^[0-9]+$/.test(szAttr) ? parseInt(szAttr, 10) : null;
        const solid = el(rPr, "solidFill");
        color = solid ? solidFillColor(solid) : null;
        const latin = el(rPr, "latin");
        if (latin) {
          const face = at(latin, "typeface") ?? "";
          const typeface = face.toLowerCase();
          // Exact match against the typeface the deck RECORDED first, then the
          // name sniff.
          //
          // The sniff alone was sound while the writer always emitted Consolas.
          // Once a deck can name its own mono font it is not: "Fira Code" and
          // "Cascadia" contain none of these words, so a code run came back as
          // plain text — a silent downgrade on a file that opens perfectly.
          //
          // The sniff stays as the fallback, because it is the only thing that
          // works for a pptx written by anything else.
          const recorded = this.monoTypeface.toLowerCase();

          if (
            (recorded !== "" && typeface === recorded) ||
            typeface.includes("consola") ||
            typeface.includes("mono") ||
            typeface.includes("courier")
          ) {
            code = true;
          } else if (face !== "") {
            font = face;
          }
        }
      }
      parsed.push({ text, b, i, u, code, sz, color, font });
    }

    return [isBullet, parsed];
  }

  /**
   * One paragraph's runs back into a line of markdown. Bold / italic shared by
   * every text run of the ELEMENT carry no markers. Mirrors PHP
   * `PptxReader::runsToMarkdown`.
   */
  private runsToMarkdown(isBullet: boolean, runs: ParsedRun[], allBold: boolean, allItalic: boolean): [string, boolean] {
    if (!runs.some((r) => r.text !== "")) {
      return [isBullet ? "- " : "", isBullet];
    }
    let parsed = runs;

    // Coalesce adjacent runs that carry the SAME decoration.
    //
    // DrawingML splits text into runs for reasons that have nothing to do with
    // emphasis — a syntax highlighter emits one run per token, all of them
    // code — and emitting a marker per run produces markdown that is not merely
    // ugly but WRONG. A highlighted `const deck = 1;` came back as
    // "`const`` deck = ``1``;`", where every pair of adjacent backticks closes
    // one span and opens the next, so re-parsing it yields the inverse of the
    // intended emphasis.
    //
    // Merging first is also what makes the output stable: the same text reads
    // the same whether the writer split it into one run or six.
    const merged: typeof parsed = [];
    for (const run of parsed) {
      const last = merged[merged.length - 1];

      if (last && last.b === run.b && last.i === run.i && last.code === run.code) {
        last.text += run.text;
        continue;
      }

      merged.push({ ...run });
    }
    parsed = merged;

    let line = "";
    let anyDecoration = false;
    for (const run of parsed) {
      const text = run.text;
      const emitBold = run.b && !allBold;
      const emitItalic = run.i && !allItalic;
      if (run.code) {
        line += "`" + text + "`";
        anyDecoration = true;
      } else if (emitBold && emitItalic) {
        line += "***" + text + "***";
        anyDecoration = true;
      } else if (emitBold) {
        line += "**" + text + "**";
        anyDecoration = true;
      } else if (emitItalic) {
        line += "*" + text + "*";
        anyDecoration = true;
      } else {
        line += text;
      }
    }

    if (isBullet) {
      return ["- " + line, true];
    }

    return [line, anyDecoration];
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

/** The elements with their entrance animations, and without the shape ids the timing tree names them by. */
function withAnimations(elements: Record<string, Any>[], slide: XmlNode): Record<string, Any>[] {
  const shapes = elements.map((element) => {
    const spid = element[SHAPE_ID] as string;
    delete element[SHAPE_ID];
    return { spid, paragraphs: element.type === "text" ? (element.content as string).split("\n").length : null };
  });
  for (const [i, animation] of readAnimations(slide, shapes)) elements[i]!.animation = animation;
  return elements;
}

/** PHP `(int)` of an attribute: junk is 0. */
function intAt(node: XmlNode | undefined, name: string): number {
  return parseInt(at(node, name) ?? "0", 10) || 0;
}

/** An `<a:xfrm>`'s rotation in 60000ths of a degree; 0 when absent or not an angle. */
function angle(xfrm: XmlNode | undefined): number {
  const rot = at(xfrm, "rot") ?? "";
  return /^-?[0-9]{1,9}$/.test(rot) ? parseInt(rot, 10) || 0 : 0;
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
 * index order; an index with no point is "". Mirrors PHP `chartPoints`.
 */
function chartPoints(ser: XmlNode, host: string): string[] {
  const h = el(ser, host);
  const count = parseInt(at(descendant(h, "ptCount"), "val") ?? "0", 10) || 0;
  const out: string[] = new Array(Math.max(0, count)).fill("");
  for (const pt of descendants(h, "pt")) {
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

interface CellLook {
  text: string;
  fill: string | null;
  color: string | null;
  bold: boolean;
  italic: boolean;
  fontSize: number | null;
  align: string | null;
  fontFamily: string | null;
}

/** The most common non-null value; a tie goes to the one seen first. Mirrors PHP `modal`. */
function modal<T extends string | number>(values: (T | null)[]): T | null {
  let best: T | null = null;
  let bestCount = 0;
  const seen = new Map<string, number>();
  for (const v of values) {
    if (v === null) continue;
    const key = (typeof v === "string" ? "s:" : "n:") + String(v);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > bestCount) {
      best = v;
      bestCount = n;
    }
  }
  return best;
}

interface ParsedRun {
  text: string;
  b: boolean;
  i: boolean;
  u: boolean;
  code: boolean;
  sz: number | null;
  color: string | null;
  font: string | null;
}

/** PHP `round($x, 2)` for the positive values the reader produces. */
function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** Design pixels on the 1920 canvas from hundredths of a point. */
function pxFromHundredths(hundredths: number): number {
  return round2((hundredths * 2) / 75);
}

/** Design pixels from EMU (12700 per point). */
function pxFromEmu(emu: number): number {
  return round2((emu * 8) / 38100);
}

/** A colour slot's sRGB value (or a system colour's last-known one), upper-case, or null. */
function schemeHex(slot: XmlNode): string | null {
  const srgb = el(slot, "srgbClr");
  const sys = el(slot, "sysClr");
  const val = (srgb ? at(srgb, "val") ?? "" : sys ? at(sys, "lastClr") ?? "" : "").toUpperCase();
  return /^[0-9A-F]{6}$/.test(val) ? val : null;
}

/**
 * A `<a:solidFill>` as the deck writes colours: `#RRGGBB`, or `rgba(r,g,b,a)`
 * below opaque. The alpha is formatted from the integer, never a float, so the
 * three engines print the same digits. Mirrors PHP `solidFillColor`.
 */
function solidFillColor(solidFill: XmlNode): string | null {
  const clr = el(solidFill, "srgbClr");
  if (!clr) return null;
  const hex = (at(clr, "val") ?? "").toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(hex)) return null;
  const alphaAttr = at(el(clr, "alpha"), "val") ?? "";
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

/** PHP `round($x, 1)`. */
function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/** PHP `(string)` of a float — JS `String` already drops trailing `.0`. */
function numToStr(n: number): string {
  return String(n);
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
