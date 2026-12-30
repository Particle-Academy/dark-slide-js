/**
 * Inline-markdown tokenizer → runs. Mirrors PHP `Helpers\MarkdownInline`.
 *
 * A marker that does not start or end a span is literal text, so `2 * 3` keeps its
 * star. Which ones do is CommonMark's rule: a span starts at a marker with
 * something other than a space after it, ends at the same marker with something
 * other than a space before it, and `_` does neither inside a word. Two things
 * differ, both to do with what decks hold: `*` does not start a span right after a
 * letter or a digit (`2*3*4` is a product), and a bold span may end after a space
 * (`**Label: **value`).
 *
 * Backslash escapes follow CommonMark: a backslash before any ASCII
 * punctuation character makes that character literal and is removed; a
 * backslash before anything else is a literal backslash. Inside a code span a
 * backslash is always literal.
 */
export interface InlineRun {
  text: string;
  b: boolean;
  i: boolean;
  code: boolean;
}

const isSpace = (ch: string): boolean => ch === " " || ch === "\t";
const isWordChar = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

/**
 * CommonMark's ASCII punctuation set: `!` to `/`, `:` to `@`, `[` to `` ` ``,
 * and `{` to `~`. Takes one UTF-16 code unit; a surrogate half is never in
 * range, so a backslash before non-ASCII stays literal (as in PHP's bytes).
 */
const isAsciiPunctuation = (ch: string): boolean => {
  const o = ch.charCodeAt(0);
  return (o >= 33 && o <= 47) || (o >= 58 && o <= 64) || (o >= 91 && o <= 96) || (o >= 123 && o <= 126);
};

export const MarkdownInline = {
  tokenize(text: string): InlineRun[] {
    // Words, code spans and markers, in order. A marker counts for nothing
    // (`turn` 0) until its partner is found.
    const pieces: { text: string; code: boolean; turn: number }[] = [];
    const open: Record<string, number[]> = { "**": [], __: [], "*": [], _: [] };
    const len = text.length;
    let buf = "";
    let i = 0;
    while (i < len) {
      const c = text[i]!;

      // CommonMark backslash escape: before ASCII punctuation the backslash
      // is dropped and the character is literal, so it can never open or
      // close a span. Before anything else the backslash is itself literal
      // and falls through below. Code spans are sliced raw, so nothing is an
      // escape inside one.
      if (c === "\\" && i + 1 < len && isAsciiPunctuation(text[i + 1]!)) {
        buf += text[i + 1]!;
        i += 2;
        continue;
      }

      // Code spans win: they swallow markers literally.
      if (c === "`") {
        const end = text.indexOf("`", i + 1);
        if (end === -1) {
          // Unmatched, so the rest is plain: a run of its own.
          pieces.push({ text: buf, code: false, turn: 0 }, { text: "", code: false, turn: 0 });
          buf = text.slice(i);
          break;
        }
        pieces.push({ text: buf, code: false, turn: 0 }, { text: text.slice(i + 1, end), code: true, turn: 0 });
        buf = "";
        i = end + 1;
        continue;
      }

      if (c !== "*" && c !== "_") {
        buf += c;
        i++;
        continue;
      }

      const marker = text[i + 1] === c ? c + c : c;
      const prev = i > 0 ? text[i - 1]! : " ";
      i += marker.length;
      const next = text[i] ?? " ";
      if (buf !== "") {
        pieces.push({ text: buf, code: false, turn: 0 });
        buf = "";
      }
      const at = pieces.length;
      const waiting = open[marker]!;
      const from = waiting[waiting.length - 1];
      let turn = 0;
      if (from !== undefined && from < at - 1 && (marker !== c || !isSpace(prev)) && (c !== "_" || !isWordChar(next))) {
        pieces[from]!.turn = 1;
        waiting.pop();
        turn = -1;
      } else if (!isSpace(next) && (marker === "**" || !isWordChar(prev))) {
        waiting.push(at);
      }
      pieces.push({ text: marker, code: false, turn });
    }
    pieces.push({ text: buf, code: false, turn: 0 });

    const runs: InlineRun[] = [];
    let bold = 0;
    let italic = 0;
    buf = "";
    for (const piece of pieces) {
      // (An empty piece ends the run before it.)
      if (!piece.code && piece.turn === 0 && piece.text !== "") {
        buf += piece.text;
        continue;
      }
      if (buf !== "") {
        runs.push({ text: buf, b: bold > 0, i: italic > 0, code: false });
        buf = "";
      }
      if (piece.code) {
        runs.push({ text: piece.text, b: bold > 0, i: italic > 0, code: true });
      } else if (piece.text.length === 2) {
        bold += piece.turn;
      } else {
        italic += piece.turn;
      }
    }
    if (buf !== "" || runs.length === 0) {
      runs.push({ text: buf, b: bold > 0, i: italic > 0, code: false });
    }

    return runs;
  },

  /** [isBullet, contentWithoutMarker]. */
  bulletPrefix(line: string): [boolean, string] {
    if (line.startsWith("- ") || line.startsWith("* ")) return [true, line.slice(2)];
    return [false, line];
  },

  /** [level (1..6, 0=none), contentWithoutMarker]. */
  headingPrefix(line: string): [number, string] {
    // PHP's white space, spelled out: a non-breaking space makes no heading there.
    const m = /^(#{1,6})[ \t\n\r\f\v]+([^\n]*)$/.exec(line);
    if (m) return [m[1]!.length, m[2]!];
    return [0, line];
  },
};
