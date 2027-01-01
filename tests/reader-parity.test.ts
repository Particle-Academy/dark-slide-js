import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src";
import { generatedFont } from "./support/generated-font";
import { allRoundTrips } from "./support/round-trip";

// Cross-engine READER parity: for the same .pptx file, the PHP dark-slide
// reader (scripts/php-read.php) and this TS port's reader should recover the
// SAME deck schema. We generate each file with the TS writer (Agent.toBytes),
// hand it to the PHP reader (capturing its JSON), and structurally compare to
// the TS reader's output.
//
// PHP/JSON ambiguity: PHP json_encode serializes an empty associative array as
// `[]` not `{}`, escapes `/` as `\/`, and may key-order differently. So we do a
// STRUCTURAL deep compare with a normalize() that:
//   - treats empty [] and empty {} as equal,
//   - sorts object keys,
//   - compares numbers by value.
// Nothing is excluded. The deck `id` used to be, because both readers minted it
// from their own clock; it is CRC-32 of the package bytes in both engines since
// dark-slide#9, so it is compared alongside everything substantive (element
// types, geometry, text, table contents, background, notes, image data).
//
// Skips automatically when `php` isn't on PATH.

const PHP_SCRIPT = join(__dirname, "..", "scripts", "php-read.php");

function php(args: string[], opts: Parameters<typeof execFileSync>[2] = {}): Buffer {
  return execFileSync("php", args, { windowsHide: true, ...opts }) as Buffer;
}

function phpAvailable(): boolean {
  try {
    php(["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const META = { author: "Parity" };

// A 1x1 transparent PNG as a data URI.
const PNG_1x1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

const SCHEMAS: Record<string, unknown> = {
  textMarkdown: {
    id: "deck-text",
    title: "Text Deck",
    metadata: META,
    theme: { name: "default", colors: { accent: "#8B5CF6" } },
    slides: [
      {
        id: "s1",
        layout: "title",
        elements: [
          {
            id: "e1",
            type: "text",
            x: 0.1,
            y: 0.3,
            w: 0.8,
            h: 0.4,
            content: "# Heading\nSome **bold** and `code` text\n- bullet one\n- bullet two",
            format: "markdown",
            style: { fontSize: 48, align: "center", color: "#0F172A", weight: "bold" },
          },
        ],
      },
    ],
  },
  shapeSlide: {
    id: "deck-shape",
    title: "Shape Deck",
    metadata: META,
    theme: { name: "default" },
    slides: [
      {
        id: "s1",
        layout: "blank",
        elements: [
          {
            id: "shp1",
            type: "shape",
            x: 0.05,
            y: 0.05,
            w: 0.4,
            h: 0.3,
            shape: "rounded-rect",
            fill: "#8B5CF6",
          },
          { id: "shp2", type: "shape", x: 0.5, y: 0.5, w: 0.3, h: 0.3, shape: "ellipse", fill: "#FF0000" },
        ],
      },
    ],
  },
  tableSlide: {
    id: "deck-table",
    title: "Table Deck",
    metadata: META,
    theme: { name: "default" },
    slides: [
      {
        id: "s1",
        layout: "blank",
        elements: [
          {
            id: "tbl1",
            type: "table",
            x: 0.05,
            y: 0.1,
            w: 0.9,
            h: 0.4,
            columns: [
              { key: "name", label: "Name" },
              { key: "score", label: "Score" },
            ],
            rows: [
              { name: "Ada", score: "99" },
              { name: "Linus", score: "88" },
            ],
          },
        ],
      },
    ],
  },
  solidBg: {
    id: "deck-solid",
    title: "Solid Bg",
    metadata: META,
    theme: { name: "default" },
    slides: [{ id: "s1", layout: "blank", background: { color: "#123456" }, elements: [] }],
  },
  gradientBg: {
    id: "deck-grad",
    title: "Gradient Bg",
    metadata: META,
    theme: { name: "default" },
    slides: [
      {
        id: "s1",
        layout: "blank",
        background: { gradient: "linear-gradient(90deg, #ff0000 0%, #00ff00 100%)" },
        elements: [],
      },
    ],
  },
  notesSlide: {
    id: "deck-notes",
    title: "Notes Deck",
    metadata: META,
    theme: { name: "default" },
    slides: [
      {
        id: "s1",
        layout: "title",
        notes: "Speaker notes line one\nline two",
        elements: [{ id: "t1", type: "text", x: 0.1, y: 0.4, w: 0.8, h: 0.2, content: "Slide One", format: "plain" }],
      },
    ],
  },
  imageSlide: {
    id: "deck-image",
    title: "Image Deck",
    metadata: META,
    theme: { name: "default" },
    slides: [
      {
        id: "s1",
        layout: "blank",
        elements: [{ id: "img1", type: "image", x: 0.1, y: 0.1, w: 0.2, h: 0.2, src: PNG_1x1, alt: "dot", fit: "contain" }],
      },
    ],
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isEmpty = (v: unknown): boolean =>
  (Array.isArray(v) && v.length === 0) || (isPlainObject(v) && Object.keys(v).length === 0);

/**
 * Normalize a parsed-JSON tree for cross-engine structural comparison:
 *   - empty [] and empty {} collapse to the same sentinel,
 *   - object keys are sorted,
 *   - numbers compare by value (already the case once parsed),
 *   - nothing is stripped. It used to drop the deck-level `id`, because both
 *     readers minted it from their own clock and the two could not agree. That
 *     made this suite silent about dark-slide#9 for as long as the bug existed:
 *     a comparison that deletes the field it cannot explain asserts nothing
 *     about it. The id is now CRC-32 of the package bytes in both engines, so
 *     it is compared like everything else.
 */
function normalize(value: Any): Any {
  if (isEmpty(value)) return "∅empty";
  if (Array.isArray(value)) return value.map(normalize);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = normalize(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * The rich-constructs reference deck, loaded from the PHP repository rather
 * than transcribed here — see the note in parity.test.ts. Without it the reader
 * comparison covers none of the constructs added in 0.7.0, and a header-less
 * table (every metadataGrid and kpiBand is one) is exactly where the two
 * readers most recently disagreed.
 */
function referenceDeck(): unknown | null {
  const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
  const file = join(srcRoot, "..", "tests", "fixtures", "reference-deck.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

SCHEMAS.roundTripCases = allRoundTrips();

const REFERENCE = referenceDeck();
if (REFERENCE !== null) {
  SCHEMAS.richConstructsReference = REFERENCE;
} else if (process.env.CI) {
  throw new Error(
    "the rich-constructs reference deck was not found next to the PHP sources; " +
      "reader parity would then cover none of the constructs added in 0.7.0.",
  );
}

const HAS_PHP = phpAvailable();

describe.skipIf(!HAS_PHP)("cross-engine reader parity (PHP vs TS)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "dark-slide-reader-parity-"));
  });

  for (const [name, schema] of Object.entries(SCHEMAS)) {
    it(`readers agree on deck content: ${name}`, () => {
      const bytes = Agent.toBytes(schema);
      const pptxFile = join(dir, `${name}.pptx`);
      writeFileSync(pptxFile, bytes);

      const phpJson = php([PHP_SCRIPT, pptxFile]).toString("utf8");
      const phpDeck = JSON.parse(phpJson);
      const tsDeck = Agent.read(bytes);

      expect(normalize(tsDeck)).toEqual(normalize(phpDeck));
    });
  }

  /**
   * The 0.8 reader additions, compared against the PHP reader on the same bytes:
   * geometry read against the file's own `<p:sldSz>` (and `theme.aspectRatio`
   * returned for a non-16:9 slide), and `metadata.embeddedFonts` for a file
   * that embeds fonts.
   */
  it("readers agree on deck content: a 2:1 slide, whose ratio divides exactly", () => {
    const deck = {
      id: "deck-read-21",
      title: "Two by one",
      metadata: META,
      theme: { name: "default", aspectRatio: 2 },
      slides: [
        {
          id: "s1",
          layout: "blank",
          elements: [{ id: "t", type: "text", x: 0.1, y: 0.5, w: 0.5, h: 0.25, content: "Middle" }],
        },
      ],
    };
    const bytes = Agent.toBytes(deck);
    const pptxFile = join(dir, "aspect21.pptx");
    writeFileSync(pptxFile, bytes);

    const phpDeck = JSON.parse(php([PHP_SCRIPT, pptxFile]).toString("utf8"));
    const tsDeck = Agent.read(bytes) as Any;

    expect(tsDeck.theme.aspectRatio).toBe(2);
    expect(phpDeck.theme.aspectRatio).toBe(2);
    expect(normalize(tsDeck)).toEqual(normalize(phpDeck));
  });

  it("readers agree on deck content: aspect43 with embedded fonts", () => {
    const deck = {
      id: "deck-read-43",
      title: "Four by three, with fonts",
      metadata: META,
      theme: { name: "default", aspectRatio: 4 / 3 },
      slides: [
        {
          id: "s1",
          layout: "blank",
          elements: [
            { id: "t", type: "text", x: 0.1, y: 0.5, w: 0.5, h: 0.25, content: "Middle", style: { fontFamily: "Qvx Display" } },
            { id: "r", type: "shape", shape: "rounded-rect", x: 0.6, y: 0.25, w: 0.3, h: 0.5, radius: 24 },
          ],
        },
      ],
    };
    const bytes = Agent.toBytes(deck, {
      fonts: {
        "Qvx Display": {
          regular: generatedFont("Qvx Display"),
          italic: generatedFont("Qvx Display", { style: "Italic", italic: true }),
        },
      },
    });
    const pptxFile = join(dir, "aspect43-fonts.pptx");
    writeFileSync(pptxFile, bytes);

    const phpDeck = JSON.parse(php([PHP_SCRIPT, pptxFile]).toString("utf8"));
    const tsDeck = Agent.read(bytes) as Any;

    // Both have to be reading the new fields, or agreement proves nothing.
    expect(tsDeck.theme.aspectRatio).toBe(4 / 3);
    expect(tsDeck.metadata.embeddedFonts).toEqual([{ typeface: "Qvx Display", variants: ["regular", "italic"] }]);
    expect(normalize(tsDeck)).toEqual(normalize(phpDeck));
  });
});

/**
 * A missing PHP must never read as a pass.
 *
 * This suite is the cross-engine guarantee for the pptx pair — the only thing
 * asserting that the PHP and TS writers agree byte-for-byte. `skipIf` made a
 * runner without PHP indistinguishable from a runner where every part matched,
 * and CI installed Node only, so it had never once executed. Locally a skip is
 * still the right call; in CI it is a silent hole.
 */
if (process.env.CI && !HAS_PHP) {
  throw new Error(
    "php is not on PATH. This suite is the cross-engine parity guarantee; " +
      "skipping it in CI would report success with no coverage. " +
      "Install PHP 8.2+ and set DARK_SLIDE_PHP_SRC to the PHP package's src/.",
  );
}

if (!HAS_PHP) {
  // eslint-disable-next-line no-console
  console.warn("[reader-parity] php not found on PATH — cross-engine tests skipped (local only; CI throws above).");
}
