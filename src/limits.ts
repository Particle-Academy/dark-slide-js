import { ArchiveRefused } from "./exceptions";
import { DEFAULT_ARCHIVE_LIMITS, type ArchiveLimits } from "./zip/source-archive";

/**
 * Every limit a read keeps to: the `limits` option of `Agent.read`, `Agent.toBytes`
 * and `Agent.convertTemplate`. They bound what an untrusted file can make a read
 * do. Raise one for files you trust, lower one to be stricter. Lengths of text are
 * UTF-8 bytes. Mirrors PHP `DarkSlide\Limits`.
 *
 * Past an archive limit the whole file is refused with
 * `ArchiveRefused("archive_limit")`; those are at least 1. Past any other the thing
 * it bounds is left out or read as something simpler, and the rest is read; 0
 * allows none.
 */
export interface Limits extends ArchiveLimits {
  /** Groups inside groups; members of a deeper one are left out. Default 32. */
  maxGroupDepth?: number;
  /** A longer link is left out, by the writer too. Default 8192. */
  maxLinkLength?: number;
  /**
   * Code is highlighted again to check that it is code, which takes longer than it
   * is long. Past this in the whole file a code block reads as text. Default 500000.
   */
  maxCodeCharacters?: number;
  /** The same for one line of code. Default 5000. */
  maxCodeLineLength?: number;
  /** The same for the name of its language. Default 64. */
  maxCodeLanguageLength?: number;
  /** Chart points a file claims to have but does not hold, in the whole file. Default 100000. */
  maxBlankChartPoints?: number;
  /** Levels of a slide's animation list searched below a click. Default 4. */
  maxAnimationDepth?: number;
}

export const DEFAULT_LIMITS: Readonly<Required<Limits>> = Object.freeze({
  ...DEFAULT_ARCHIVE_LIMITS,
  maxGroupDepth: 32,
  maxLinkLength: 8192,
  maxCodeCharacters: 500000,
  maxCodeLineLength: 5000,
  maxCodeLanguageLength: 64,
  maxBlankChartPoints: 100000,
  maxAnimationDepth: 4,
});

const own = (of: object, key: string): boolean => Object.prototype.hasOwnProperty.call(of, key);

/**
 * The limits to use: the defaults with the `limits` of `options` over them. A name
 * that is not one of them, or a value that is not a whole number, is refused with
 * `ArchiveRefused("archive_limits")`, so a typing mistake cannot leave a file
 * unbounded.
 */
export function limitsFrom(options: { limits?: Limits } | null | undefined): Required<Limits> {
  const limits = options?.limits ?? {};
  if (typeof limits !== "object" || Array.isArray(limits)) throw new ArchiveRefused("archive_limits");
  for (const [name, value] of Object.entries(limits)) {
    const least = own(DEFAULT_ARCHIVE_LIMITS, name) ? 1 : 0;
    if (!own(DEFAULT_LIMITS, name) || !Number.isSafeInteger(value) || value < least) throw new ArchiveRefused("archive_limits");
  }
  return { ...DEFAULT_LIMITS, ...limits };
}

/** Those of them that bound the archive. */
export function archiveLimits(limits: Required<Limits>): Required<ArchiveLimits> {
  const { maxArchiveBytes, maxEntries, maxPartBytes, maxExpandedBytes, maxCompressionRatio, maxAttributes, maxNamespaceLookups } = limits;
  return { maxArchiveBytes, maxEntries, maxPartBytes, maxExpandedBytes, maxCompressionRatio, maxAttributes, maxNamespaceLookups };
}
