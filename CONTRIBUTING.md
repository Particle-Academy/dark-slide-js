# Contributing to @particle-academy/dark-slide (Node / TypeScript)

Notes for anyone, human or agent, working ON this package's code. How to USE the
package is in [AGENTS.md](./AGENTS.md); what it is, is in [README.md](./README.md).
`CLAUDE.md` is a symlink to this file, so Claude Code reads these notes when it
works in this repo.

This file describes **this repository's code**: its API, its invariants, and the
traps in it. Process rules — release lifecycle, publishing, version policy,
backports — live in the envelope's `RULES.md` and must never be copied here; a
copy on a maintenance branch would freeze a rule that has since changed, with
nothing to flag it.

## What this is

A zero-dependency, isomorphic `.pptx` writer + reader — its own zip and inflate
implementations live in `src/zip/`, deliberately, so the package runs in a
browser and adds no supply chain. It is one of three engines that must produce
the same document from the same deck:

| | |
|---|---|
| PHP | `particle-academy/dark-slide` — **the reference** |
| Node | this repo |
| Python | `fancy-dark-slide` |

## The invariant everything else serves

> **`Agent.toBytes()` must emit byte-identical OOXML parts to the PHP engine.**

`tests/parity.test.ts` runs the PHP writer as a subprocess and diffs every part
for every fixture. That is the definition of done for any writer change. It
follows that:

- **Never build XML with a DOM or a serialiser on the write side.** Attribute
  order, self-closing style and the absence of inter-element whitespace are all
  part of the output. `helpers/xml.ts` is an escaper and the writer concatenates
  strings.
- **`docProps/core.xml`'s two `<dcterms:*>` values are MASKED before
  comparison**, and what the mask covers changed in 0.12.0 (dark-slide#10). It
  used to hide a stamp no caller could influence in either engine. Now all three
  read `metadata.created` / `metadata.modified` from the deck, with `modified`
  falling back to `created`, so a deck that supplies them is byte-identical
  across the trio. **Only the DEFAULT still differs** — PHP and this engine fall
  back to the clock, the Python port to a 1980 sentinel — which is why the mask
  stays. The Python port records the same thing in its ledger; both are honest,
  and neither should quietly grow a second entry.

  Worth knowing that the mask is what let the bug live: a comparison configured
  not to look at a field asserts nothing about it, and this is the second time
  that shape has been recorded in this file (see the deck id below). Pinning the
  fixtures' timestamps would remove the need for the mask; it was left alone
  because it changes a fixture three parity suites compare on.
- **The zip container is never compared and never can be.** PHP writes DEFLATE
  with real mtimes; this writes STORE with a fixed 1980 date. The comparison
  unzips both and diffs parts, which is the real contract anyway — a reader sees
  parts, never the compression.
- **`read()` is a PURE function of its bytes**, and that is a contract rather
  than an observation. The same package read twice — in the same second or a
  year apart, on any machine — returns an identical structure, down to every
  generated id, because consumers store reads and DIFF them: one clock- or
  RNG-derived field turns a diff of unchanged content into a whole-deck replace.
  The deck id is CRC-32 over a canonical encoding of the deck itself; an element
  whose `<p:cNvPr>` carries no `name` is numbered by its position in the file.
  (Our own writer names every `<p:cNvPr>` the reader consults — measured across
  10 fixtures and 27 such nodes — so our decks never reach that fallback; files
  from other producers are what reach it.) Nothing on the read
  side may put the clock, a random number or the environment into a returned
  value. Guarded by `tests/reader-is-pure.test.ts`.

  Both parity suites used to DELETE the deck id before comparing, so neither
  could see this — a comparison that drops the field it cannot explain asserts
  nothing about it, and all three engines had the same bug, which a suite that
  only detects disagreement will never report.

  **The id is a digest of the CONTENT, and that took three releases to get
  right.** 0.8.1 hashed the whole package, so it followed the writer's clock.
  0.8.2 excluded the clock-bearing `docProps/core.xml`, which removed ONE source
  of byte variance and left the rest — a deck with a shape or a code block
  re-serialises to different `ppt/slides/slideN.xml` bytes, so the id still moved
  while the structure sat perfectly still. Bytes were simply the wrong basis: a
  digest of bytes identifies a SERIALISATION, and no exclusion list makes two
  serialisations of one deck byte-equal.

  **The canonical encoding is a cross-engine contract, not an implementation
  detail.** Three engines must digest one structure to one value, so the encoding
  is written out in full in each reader and must be changed in all three at once.
  The traps it exists to close: number TYPE differs by language (`int/int` is an
  int in PHP, always a float in Python, always a double in JS) and float
  RENDERING depends on PHP's `serialize_precision` ini, so numbers go in as raw
  IEEE-754 bits; PHP cannot tell an empty list from an empty map, so both
  collapse to one marker; keys are sorted, and every key a read deck contains is
  machine-generated ASCII, which the purity suite CHECKS rather than assumes.

  **`tests/fixtures/foreign-libreoffice.pptx` is the first `.pptx` fixture any of the three repos
  ever had.** Every other fixture is written by our own writer at test time,
  which is one blind spot shared by all three — the reader's RNG path went
  unexercised the same way. It is produced with LibreOffice; regenerate it with
  the command in the purity suite's docblock.

- **A missing PHP is a FAILURE in CI, not a skip.** `describe.skipIf` made a
  runner without PHP indistinguishable from one where every part matched, and CI
  installed Node only, so the suite had never once executed. The throw at the
  bottom of `parity.test.ts` exists for that reason; do not soften it.

## Layout

```
src/
  agent.ts                  the public façade
  schema/                   schema · validator · repairer · types
  writer/pptx-writer.ts     string building; the byte contract lives here
  reader/pptx-reader.ts     a hand-rolled parser; best-effort, degrades
  table/table-resolver.ts   loose table element -> fully-decided cells
  table/composites.ts       kpiBand / metadataGrid -> a table element
  text/box-decoration.ts    a text box's fill, outline, radius, insets, accent bar
  helpers/                  xml · color · emu · markdown-inline · syntax-highlighter
                            · chart-translator
  zip/                      the vendored zip writer, reader and inflate
```

## The table model

`table/table-resolver.ts` is a **pure function**: a loose table element and a
theme in, a table whose every cell carries every decision out. The writer
serialises what it is handed.

Its output is in **points and 6-digit hex, never EMU**, deliberately — the same
decisions are what `last-word` needs for docx, and a model expressed in one
format's units cannot be shared. Pinned cross-language in `fancy-conformance`
as `dark-slide/table-cell-model`.

**Precedence is the design**, and it is the half byte parity cannot reach:

```
cell > row > column > band (header|stripe|body) > table > theme > default
```

**An absent key and a `false` key are different.** Absent falls through; `false`
STOPS the chain and means off. That is why the resolver tests key presence with
`in` rather than reaching for `??`, which passes the common case and fails every
"turn this one off" case.

## Traps

### 1. `<a:tcPr>` has a fixed child order

`lnL, lnR, lnT, lnB, …, fill`. Fill first parses fine and produces a file whose
**fill is dropped** by the reader.

### 2. `gridSpan` / `rowSpan` / `hMerge` / `vMerge` belong on `<a:tc>`

Not on `<a:tcPr>`. On `tcPr` they are well-formed and **silently ignored** — the
table renders unmerged with no error anywhere.

### 3. "No border" is STATED, never omitted

An absent `<a:lnL>` is an *unspecified* rule, not an absent one, and a reader
supplies its own default. LibreOffice draws a full grid over a table with no
line elements at all. Emit `<a:lnL><a:noFill/></a:lnL>`.

Same shape for shapes: `<a:ln w="0">` is a **hairline** everywhere, not an
absence. "No outline" is `<a:ln><a:noFill/></a:ln>`.

### 4. A left accent bar is a gradient, not a second shape

DrawingML has no per-side border on a shape. `<a:gradFill>` with two stops at
ADJACENT positions is a hard edge, so `box-decoration.ts` paints the bar and the
tint in ONE shape — no extra element, no z-order for the author to get right,
and no second shape id for the animation builder to renumber.

### 5. Every length is a design pixel, converted in ONE place

`helpers/design-units.ts` `DesignUnits.toPt()` is `px * 720 / designWidth`, where
`designWidth` is `theme.slideWidth ?? 1920` and 720 is the 10in slide in points.
`fontSize: 96` is 36pt, 5% of the slide width in PowerPoint and fancy-slides alike.

- It applies to every AUTHORED length: `fontSize` (floor 1pt), `strokeWidth`,
  `letterSpacing`, `spaceBefore`/`spaceAfter`, `padding`, `radius` (text boxes AND
  `rounded-rect` shapes, through the shared `roundRectGeometry`), border and
  accent-bar widths, table row heights, and the composites' own defaults.
- It does NOT apply to PowerPoint-native defaults nobody authored: the 7.2pt /
  3.6pt insets, a 1pt box outline, a 0.75pt table rule, 40pt / 30pt minimum rows,
  a 4pt accent bar, the 8pt gutter.
- Keep the operation order `px * 720 / width`, identical to PHP and Python. Every
  EMU and hundredths-of-a-point value is rounded from it, and the default canvas
  lands on exact ties (1px = 0.375pt = 4762.5 EMU) where a different order could
  cross a rounding boundary. `canvasDefaultLengths` in the parity suite pins them.
- `theme.aspectRatio` shapes the slide height (`DesignUnits.slideHeightEmu()`), so
  every Y conversion takes `this.slideHeightEmu`, never the 16:9 default; the
  reader parses `<p:sldSz>` for the same reason.
- A roundRect corner is `min(w, h) * adj / 100000` (LibreOffice's preset table).
  It used to divide by HALF the shorter side.

**Until 0.8 this was a halving** (`fontSize / 2`, 8pt floor) with every other
length taken as points. `theme.slideWidth: 1440` reproduces the old halving
exactly; the PHP reference fixture uses it with its former point lengths doubled.

### 6. `Math.round` is not PHP's `round`

PHP rounds half AWAY FROM ZERO; JS rounds half toward +∞. They agree on every
positive value, so it shows only below zero: an element off the slide's left or
top edge, a negative rotation, tight letter spacing. Use `phpRound` from
`src/helpers/emu.ts` for any number that lands in the file. The Python port has
`php_round` for the same reason.

### 7. Composites are sugar and read back as their expansion

`kpiBand` and `metadataGrid` become a `table` in `buildElementXml` before
anything is serialised — no new OOXML, no new reader shape, and
`@particle-academy/fancy-slides` keeps a schema it can render. The cost is a
one-way loss: read a deck back and a composite is the table it became.

### 8. The reader must not assume a header row

Whether row 0 is a header is declared by `<a:tblPr firstRow="1">`. Assuming it
promoted a row of DATA to column labels and dropped it. Every `metadataGrid` and
`kpiBand` is a header-less table.

### 9. Divergences from PHP that are RULINGS, not bugs

Where the engines already disagree, the Python port follows PHP so the tally
stays 2-1 rather than becoming a three-way split. The live ones are listed in
`dark-slide-py/AGENTS.md`; do not "fix" one of them here without landing all
three.

### 10. Every part goes through `reader/xml.ts`, which refuses a DOCTYPE

A presentation part never legitimately carries one, and the hand-written parser
stops at any declaration rather than trying to skip it. Parts reach it through
`decodePart`, so the check reads what the part says in whatever encoding it uses,
and a part read with patterns goes through `readablePart` for the same reason. A
refusal looks like malformed XML, so each caller keeps its handling of a part it
cannot read. The exception is `[Content_Types].xml`, whose declarations decide
which other refusals apply: a refusal there refuses the package with
`ArchiveRefused`. A test fails if `src/` decodes a part or looks for a DOCTYPE
anywhere else. `tests/doctype-refusal.test.ts` holds the cases.

### 11. What a read must keep to

- **What the writer expresses, the reader returns.** `round-trip-cases.json` has
  a case for every field of the schema, or a reason in `notRecoverable`, and a
  test fails for a field with neither. Add the case with the field. The file is
  generated once and copied to all three engines; the copies must stay the same.
- **A near match is left out.** An effect, transition, dash or bullet the schema
  has no word for gives no key. Mapping it to a similar one would change a
  person's deck on the next write.
- **A code block is only read as `code` while it is still one.** The writer
  leaves a note in the shape's `p:extLst`; the reader highlights the words again
  and wants the same runs, colours and face. Any edit makes it a plain text box.
  So a change to the highlighter turns the code blocks of older files into text.

## Embedded fonts (`src/fonts/`)

Opt-in through the write options (`fonts: { typeface: { variant: bytes } }`),
never through the deck: an agent names a face, the host supplies the licensed
file. Bytes only here (isomorphic); the PHP engine also accepts a path.

- **`.fntdata` is an EOT, not a `.ttf`.** Verified by rendering in LibreOffice 26:
  an uncompressed EOT renders the embedded face; the same font stored raw falls
  back. The opt-in render test (`DARK_SLIDE_RENDER=1`) checks this writer's
  output through LibreOffice.
- **Byte-identical to PHP**, header included (charset 1, NUL-terminated UTF-16LE
  names). The `embeddedFonts` parity case compares `.fntdata` as BYTES; the
  shared part comparison decodes only `.xml` / `.rels`, because a binary decoded
  through UTF-8 can read equal when it is not.
- **Refusals match PHP's text** and are collected and thrown together as
  `FontEmbeddingException` before anything is written.
- **No font supplied means no byte changes.** `embedTrueTypeFonts="1"` replaces
  `saveSubsetFonts="1"` only when a font is embedded.
- **PowerPoint and Google Slides are not verified.**
- Tests generate their own TrueType font (`tests/support/generated-font.ts`),
  byte-identical to PHP's `tests/Support/GeneratedFont`.

## The agent guide is shipped surface

`agent-guide/professional-decks.md` (embedded as `src/agent-guide.json`) is what
`Agent.guide()` returns and what a model builds from, so it is part of the API.
Release checklist:

- [ ] guide reviewed against this release's CHANGELOG

`tests/agent-guide-covers-the-api.test.ts` fails on an `Agent` function the
guide never names; it cannot tell whether a new option or behaviour is
described, which is what the review is for. The PHP copy is canonical.

## Testing

```bash
npm ci
npm test                 # vitest: units + parity + reader parity
npx tsc --noEmit         # lint
```

The parity suites load `tests/fixtures/reference-deck.json` **from the PHP
repository** — via `DARK_SLIDE_PHP_SRC` or the sibling checkout — rather than
carrying a copy, so all three engines are compared on the same bytes instead of
on three transcriptions of the same intent.
