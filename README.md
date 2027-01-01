# @particle-academy/dark-slide

[![Fancified](art/fancified.svg)](https://particle.academy)

Zero-dependency, **isomorphic** (browser + Node) `.pptx` writer + reader for
agentic deck creation. The Node/TypeScript mirror of the PHP
[`particle-academy/dark-slide`](https://github.com/Particle-Academy/dark-slide)
— same deck schema in, same `.pptx` out. The parity suite runs the PHP engine
and requires every OOXML part to match byte for byte.

The deck schema is identical to
[`@particle-academy/fancy-slides`](https://github.com/Particle-Academy/fancy-slides),
so a `fancy-slides` DeckEditor deck exports to PowerPoint with no translation —
in the browser or in Node.

Archive reads enforce [limits you can set](#limits): 64 MiB input/part, 256 MiB
expanded data, 16,384 members and 1000:1 expansion by default. Invalid, duplicate, unsafe or unsupported entries raise
the exported `ArchiveRefused` with a constant `reason`. Advanced callers can
pass `ArchiveLimits` as the second `unzipSync()` argument. These checks concern
ZIP input; they do not promise support for every PowerPoint XML construct.

```ts
import { Agent } from "@particle-academy/dark-slide";

const deck = {
  id: "d1",
  title: "Quarterly Review",
  theme: { name: "default" },
  slides: [
    {
      id: "s1",
      layout: "title",
      elements: [
        { id: "t1", type: "text", x: 0.1, y: 0.4, w: 0.8, h: 0.2, content: "# Q3 Results" },
      ],
    },
  ],
};

const bytes: Uint8Array = Agent.toBytes(deck); // universal
await Agent.write(deck, "deck.pptx"); // Node only
```

<!-- fancy-agents-note:start -->
> **For agents.** This package is listed on the Fancy MCP catalog server at
> `https://ui.particle.academy/mcp` (streamable HTTP, no API key; MCP id `fancy-ui`),
> with install commands and docs, alongside the rest of the kit. How an agent
> installs and uses this package is in [AGENTS.md](https://github.com/Particle-Academy/dark-slide-js/blob/main/AGENTS.md).
<!-- fancy-agents-note:end -->

## User-supplied contents

Pass bytes for document contents, not a string pathname. The typed byte readers
already keep those inputs separate; their behavior is unchanged. The shared
guide also documents the PHP host's explicit source selection.

## API

`Agent` (static) mirrors the PHP surface:

- `validate(deck)` → structured errors `{path, expected, got, value, hint}[]`
- `validateAndRepair(deck)` → `{ok, schema, errors}`
- `toBytes(deck, opts?)` → `Uint8Array` (universal)
- `write(deck, path, opts?)` → `{path, bytes, slides}` (Node only)
- `read(bytes)` / `fromBytes(bytes)` → deck schema (universal)
- `describe(deck)` → plain-text summary
- `jsonSchema()` → JSON Schema for LLM tool-use

Coordinates are `0..1` fractions of the slide; text supports inline markdown
(`**bold**`, `*italic*`, `` `code` ``, `#`/`##`/`###` headings). A link goes on a
whole element, as `href`; `[label](url)` inside text is written as those characters.

## PowerPoint templates (.potx)

A `.potx` is a `.pptx` whose main part is declared a template. `Agent.read()`
reads one exactly as its twin and adds `sourceKind: "template"` (the deck `id`
is unchanged by it). A presentation read has no `sourceKind` key.

```ts
import { Agent, convertTemplate } from "@particle-academy/dark-slide";

Agent.read(potxBytes).sourceKind;        // "template"
convertTemplate(potxBytes);              // .pptx bytes ("document" | "template" | null = flip)
```

```
npx dark-slide template:convert brand.potx brand.pptx
npx dark-slide template:convert deck.pptx deck.potx --to=template
```

Only the content-type value in `[Content_Types].xml` changes; every other zip
member is copied as its original record. Refused with `OfficeTemplateRefused`
(constant `reason`): `.potm` (`macro_enabled`), another family's template
(`family_mismatch`). Archive guards apply first. `.otp` / `.odp` are not
handled: there is no ODF presentation reader.

### Limits

A file can come from anyone, so a read is bounded. Every bound is yours to set:
raise one for files you trust, lower one to be stricter.

```ts
const deck = Agent.read(bytes, { limits: { maxArchiveBytes: 200_000_000 } });
```

| Limit | Default | Past it |
| --- | --- | --- |
| `maxArchiveBytes` | 67108864 | the file is refused: its size |
| `maxEntries` | 16384 | the file is refused: how many parts it holds |
| `maxPartBytes` | 67108864 | the file is refused: one part, expanded |
| `maxExpandedBytes` | 268435456 | the file is refused: stored expanded parts plus additional content uses and derived text beyond what its source stores |
| `maxCompressionRatio` | 1000 | the file is refused: how much a part expands |
| `maxAttributes` | 256 | the file is refused: attributes on one XML element |
| `maxNamespaceLookups` | 250000000 | the file is refused: namespace declarations in scope, added up over its elements and attributes |
| `maxGroupDepth` | 32 | what is in a deeper group is left out |
| `maxLinkLength` | 8192 | the link is left out, by the writer too |
| `maxCodeCharacters` | 500000 | later code blocks in the file read as text |
| `maxCodeLineLength` | 5000 | the code block reads as text |
| `maxCodeLanguageLength` | 64 | the code block reads as text |
| `maxBlankChartPoints` | 100000 | points the file claims but does not hold are left out |
| `maxAnimationDepth` | 4 | an effect nested deeper below its click is left out |

The expanded-byte budget is shared across the whole file. A stored part
counts once; additional uses as content (including notes and charts)
count again. Borrowing cached layout, master or theme metadata adds no byte
charge. Chart text derived beyond the text stored in that series shares
the same budget. Counts start fresh for each read.

A picture used many times is encoded once and held once in memory per read;
its uses share the same data URI and add no repeated-byte charge. An app
that serializes the deck as JSON writes that picture out at every use.
If you do that with files from other people, limit your own output size.

When writing, identical picture bytes with the same extension share one media
part across image elements, backgrounds and chart images. Inline sources are
decoded once per write; handling of other sources is unchanged. Part names
follow the first use, while relationship IDs remain per use.
The writer has no picture-count or picture-byte cap: archive limits apply to
reading the resulting file, where each stored media part counts once. Fonts
and link limits are unchanged.

Lengths of text are UTF-8 bytes. `convertTemplate()` takes the first seven, and `write()` and `toBytes()`
take `maxLinkLength`. A name that is not in the table, or a value that is not a
whole number, raises `ArchiveRefused` with the reason `archive_limits`.

## Reading is deterministic

Every field this package writes and the file holds comes back: position, order,
`rotation`, `href`, picture `fit` / `crop` / `alt`, transitions, animations, text
and table styling, and code blocks as `code`. The file does not hold deck and
slide ids, `theme.name`, `theme.slideWidth`, `narration`, slide `metadata`, a
background's `imageFit`, or an element's `z`, `locked` and `hidden`. In another
program's file, an effect the schema has no word for is left out.

**Files from other programs.** A deck states lengths on a canvas 1920 wide, so a
length is read as its share of the slide it is on: 18pt on PowerPoint's 13.33 inch
slide is `fontSize: 36`. The slide this package writes is always 10 inches wide, with
the shape the deck has. Colours given by the theme's names read as the colours
they stand for, with `lumMod`, `lumOff`, `tint`, `shade` and `alpha` applied. What a
shape takes from a style, a placeholder or the master (its size of type, for one)
is not looked up, and is left out.

A `direction`, on a slide transition, a fly-in and a wipe alike, is the side it
comes from: `left` = from the left edge, `right` = from the right edge, `up` =
from the bottom edge moving up, `down` = from the top edge moving down.

`Agent.read()` is a **pure function of its bytes.** The same `.pptx` read twice
— in the same second or a year apart, on this machine or another — returns an
identical structure, down to every generated id. Reads can therefore be stored
and diffed: two reads of unchanged bytes diff to nothing.

The deck `id` is `imported-<crc32 of the deck>`, and an element whose
`<p:cNvPr>` carries no `name` to borrow one from gets `imported-<slide>-<nth>`
from its position in the file.

The CRC-32 is taken over the **deck this returns**, not over the package bytes.
That distinction is the whole point: a digest of bytes identifies a
*serialisation*, and two serialisations of one deck are never byte-equal — a
re-save rewrites `ppt/slides/slideN.xml` for a deck carrying a shape or a code
block, quite apart from the save timestamp. So the guarantee is:

> **Any two byte layouts that read to the same structure get the same id.**

Read that precisely. It does **not** say that a file from another producer and
one of ours "of the same deck" share an id — that holds only as far as `read()`
normalises them to the same structure, which is not promised.

Before 0.8.1 the first came from `Date.now()` and the second from `Math.random()`. 0.8.1 and 0.8.2
both derived it from the package bytes, which is why 0.8.3 is the third attempt
at one defect.

## What is lost without a word

These changes happen without a word: no error, and nothing in the result says so.
If one matters to your app, keep the original file, and show a deck you did not
write as read-only.

In a deck this package wrote itself:

- An SVG picture with `contain`, `cover` or `scale-down` is stretched, and reads as `fill`.
- A background's `imageFit` is ignored: the picture is stretched.
- `weight` is bold or not. 600 comes back as 700; 300 and 500 are lost.
- An `accentBar` at the top or bottom becomes one at the left.
- An outline, an accent bar and the fill or rules of a table cell are written solid, however see-through they were.

In a deck from another program:

- Everything on the master and the layout: a template comes back without its artwork.
- Shapes other than `rect`, `rounded-rect`, `ellipse`, `triangle`, `line` and `arrow`, connectors, SmartArt, ink and comments. A shape with words keeps the words.
- A gradient or pattern becomes its first or foreground colour. A picture as a fill is no fill.
- Colours and sizes a shape, a placeholder or a table takes from a style. Text that states no size or colour is written at 28 pixels in the deck's text colour, and a shape that states no outline gets one in the accent colour.
- A link, colour, size or typeface on part of a text. The text takes the look of its first words.
- The sizes of text in a chart.
- Numbering starts again after an item with a line break in it, and its later lines lose their indent.
- Shadows and other effects, and transitions other than fade, push and circle and entrances other than fade, fly-in, zoom and wipe.
- The size of the slide. It is written 10 inches wide, in the same shape.

## Units: one design canvas

Decks are drawn at the size fancy-slides draws them.

- **Position and size** (`x`, `y`, `w`, `h`) are `0..1` fractions of the slide.
- **Every length** (`fontSize`, `strokeWidth`, `letterSpacing`, `spaceBefore`,
  `spaceAfter`, `padding`, `radius`, border and accent-bar widths, table row
  heights) is a design pixel on a canvas `theme.slideWidth` wide (1920 by
  default), and keeps its share of the slide: `points = px × 720 / slideWidth`.
  `fontSize: 96` is 36pt, 5% of the slide width.
- **`theme.aspectRatio`** (width / height, 16/9 by default) shapes the slide,
  which is always 10 inches wide.

`Agent.jsonSchema()` describes every field with its unit and a worked example.

**Upgrading from 0.7:** 0.7 halved `fontSize` into points and took the other
lengths as points. To keep 0.7's output exactly, set `theme.slideWidth: 1440`
and double every length that was in points. Font sizes stay as they are.

## Embedding fonts

A theme naming a typeface renders in it only where it is installed. To carry the
font in the file, pass its bytes when writing:

```ts
const bytes = Agent.toBytes(deck, {
  fonts: {
    "Bebas Neue": { regular: bebasRegular },
    Inter: { regular: interRegular, bold: interBold },
  },
});
```

Variants are `regular`, `bold`, `italic` and `boldItalic`, each a `Uint8Array`
or `ArrayBuffer` (this package never reads a path; the PHP engine also accepts
one). Fonts are written as uncompressed Embedded OpenType, verified rendering in
LibreOffice 26; PowerPoint and Google Slides are not verified.

A font whose licence (`fsType`) forbids embedding, a CFF `.otf` or `.ttc`, or a
file whose family name is not the typeface it was given for throws
`FontEmbeddingException`, listing every problem, before anything is written.
`Agent.read()` reports embedded typefaces in `metadata.embeddedFonts`.

---

## ⭐ Star Fancy Dev Kit

If this package is useful to you, a quick ⭐ on the repo really helps us build a better kit. Thank you!
