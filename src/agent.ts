/**
 * Agent — the structured-tool surface for DarkSlide. Mirrors PHP `Agent`.
 * Universal methods are synchronous; file-touching methods (`write`) are async
 * and Node-only (browsers have no sync FS).
 */

import agentGuide from "./agent-guide.json";
import { SchemaException } from "./exceptions";
import { EmbeddedFonts } from "./fonts/embedded-fonts";
import { archiveLimits, limitsFrom } from "./limits";
import { PptxReader } from "./reader/pptx-reader";
import { Repairer } from "./schema/repairer";
import { Schema } from "./schema/schema";
import type { ReadOptions, RepairResult, ValidationError, WriteOptions, WriteResult } from "./schema/types";
import { Validator } from "./schema/validator";
import { PptxWriter } from "./writer/pptx-writer";
import { lintDeck, type LintFinding } from "./lint";
import { convert as convertOfficeTemplate, type SourceKind } from "./zip/office-template";

/** This package's own version, pinned to package.json by `version.test.ts`. */
export const VERSION = "0.22.1";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function toU8(input: Uint8Array | ArrayBuffer): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

/**
 * `fonts` embeds typefaces in the file: `typeface => { variant: bytes }`,
 * variants `regular`, `bold`, `italic`, `boldItalic`. See `EmbeddedFonts`. A
 * font that cannot be embedded throws `FontEmbeddingException` before anything
 * is written.
 */
function makeWriter(options: WriteOptions = {}): PptxWriter {
  const fonts = options.fonts;
  return new PptxWriter(
    options.tempDir ?? null,
    options.allowHttpImages ?? false,
    fonts !== undefined && fonts !== null && Object.keys(fonts).length > 0 ? EmbeddedFonts.fromOptions(fonts) : null,
    limitsFrom(options).maxLinkLength,
  );
}

function assertValid(deck: Any): void {
  const errors = new Validator().validate(deck);
  if (errors.length > 0) {
    throw new SchemaException(
      "Deck failed schema validation. Call Agent::validateAndRepair() for a recoverable form.",
      errors,
    );
  }
}

export const Agent = {
  /** Validate a deck without writing. Empty array = valid. */
  validate(deck: Any): ValidationError[] {
    return new Validator().validate(deck);
  },

  /**
   * Validate + apply heuristic repairs. Returns `{ ok, schema, errors }` where
   * `ok` is true when the (possibly repaired) deck validates clean.
   */
  validateAndRepair(deck: Any): RepairResult {
    const errors = this.validate(deck);
    if (errors.length === 0) {
      return { ok: true, schema: deck, errors: [] };
    }
    const repaired = new Repairer().repair(deck);
    const remaining = this.validate(repaired);

    return {
      ok: remaining.length === 0,
      schema: repaired,
      errors: remaining,
    };
  },

  /** PPTX bytes for a deck (no temp file). Universal. Throws SchemaException if invalid. */
  toBytes(deck: Any, options: WriteOptions = {}): Uint8Array {
    assertValid(deck);
    return makeWriter(options).toBytes(deck);
  },

  /** Write a deck to disk as a PPTX file (Node only). Throws SchemaException if invalid. */
  async write(deck: Any, path: string, options: WriteOptions = {}): Promise<WriteResult> {
    assertValid(deck);
    const bytes = makeWriter(options).toBytes(deck);
    const fs = await import("node:fs");
    fs.writeFileSync(path, bytes);
    return { path, bytes: bytes.length, slides: deck?.slides?.length ?? 0 };
  },

  /**
   * Read PPTX bytes back into the Deck schema. Universal.
   *
   * `limits` changes what an untrusted file can make this do; the defaults are
   * safe: `Agent.read(bytes, { limits: { maxArchiveBytes: 200_000_000 } })`.
   */
  read(input: Uint8Array | ArrayBuffer, options: ReadOptions = {}): Record<string, unknown> {
    return new PptxReader().read(toU8(input), options);
  },

  /** Alias for {@see read}. */
  fromBytes(input: Uint8Array | ArrayBuffer, options: ReadOptions = {}): Record<string, unknown> {
    return new PptxReader().read(toU8(input), options);
  },

  /**
   * Turn a PowerPoint `.potx` template into its `.pptx` twin, or back. `to` is
   * `document`, `template`, or null/omitted to flip. Mirrors PHP
   * `Agent::convertTemplate()`.
   *
   * Only the main part's content-type value in `[Content_Types].xml` is
   * rewritten; every other member is copied as its original zip record, byte
   * for byte. Macro-enabled packages (.potm, .pptm) are refused, and so are
   * OpenDocument presentations: dark-slide does not read them. Throws
   * `OfficeTemplateRefused` or `ArchiveRefused`.
   */
  convertTemplate(input: Uint8Array | ArrayBuffer, to: SourceKind | null = null, options: ReadOptions = {}): Uint8Array {
    return convertOfficeTemplate(toU8(input), to, archiveLimits(limitsFrom(options)));
  },

  /**
   * Layout problems that will show on the slides, read-only. Mirrors PHP
   * `Agent::lint`; hand the findings back to the agent that built the deck.
   */
  lint(deck: Any): LintFinding[] {
    return lintDeck(deck);
  },

  /** Plain-text summary of a deck. Mirrors PHP `Agent::describe`. */
  describe(deck: Any): string {
    const title = String(deck?.title ?? "Untitled");
    const themeName = String(deck?.theme?.name ?? Schema.DEFAULT_THEME_NAME);
    const slides: Any[] = deck?.slides ?? [];
    const slideCount = slides.length;

    const elementCounts: Record<string, number> = {};
    for (const slide of slides) {
      for (const element of slide?.elements ?? []) {
        const type = String(element?.type ?? "unknown");
        elementCounts[type] = (elementCounts[type] ?? 0) + 1;
      }
    }

    const lines = [`Deck: ${title}`, `Theme: ${themeName}`, `Slides: ${slideCount}`];
    const keys = Object.keys(elementCounts);
    if (keys.length > 0) {
      const parts = keys.map((type) => `${elementCounts[type]} ${type}`);
      lines.push("Elements: " + parts.join(", "));
    }

    return lines.join("\n");
  },

  /** JSON Schema export for LLM tool-use registration. */
  jsonSchema(): Record<string, unknown> {
    return Schema.jsonSchema();
  },

  /**
   * The agent guide: what makes this kind of file professional, and the schema
   * idioms that produce it. Give it to a model with the schema; it works with any
   * agent loop. Byte-identical to the PHP package's agent-guide/professional-decks.md.
   */
  guide(): string {
    return (agentGuide as { guide: string }).guide;
  },

  version(): string {
    return VERSION;
  },
};

/** {@link Agent.convertTemplate} as a plain function. */
export function convertTemplate(input: Uint8Array | ArrayBuffer, to: SourceKind | null = null, options: ReadOptions = {}): Uint8Array {
  return Agent.convertTemplate(input, to, options);
}
