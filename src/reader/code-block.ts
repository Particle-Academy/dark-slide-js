/**
 * A code block, recognised by the note the writer leaves on the shape
 * (`CODE_EXT_URI`) AND by its looks: the note alone would turn a box someone has
 * since rewritten in PowerPoint back into code. Mirrors PHP `Reader\CodeBlock`.
 *
 * The words are highlighted again in the recorded language. Only when that gives
 * the very runs the file holds, in the same colours, one size and the mono face,
 * on the writer's own background, is it still our block. Anything else is an
 * ordinary text box, and reads as one.
 */
import { SyntaxHighlighter } from "../helpers/syntax-highlighter";
import { attr, color, number } from "./drawing";
import { fromHundredths } from "./pixels";
import { deepText, el, els, type XmlNode } from "./xml";

/**
 * Extension uri under which a code block says that it is one, on its shape's
 * `<p:nvPr>`, with the language it was highlighted in. Without it a code block is
 * a text box in a mono face, and reads back as that.
 */
export const CODE_EXT_URI = "urn:particle-academy:dark-slide:code";

const BACKGROUND = "#0F172A";

/** Highlighting takes longer than its input is long, so both are bounded, in UTF-8 bytes. */
const MAX_LINE = 5000;
const MAX_LANGUAGE = 64;

const ENCODER = new TextEncoder();

export interface ReadCode {
  code: string;
  language?: string;
  style: { fontSize: number };
}

/** @param budget how many more bytes this read may highlight; reduced by what was used */
export function readCode(
  sp: XmlNode,
  spPr: XmlNode | undefined,
  body: XmlNode | undefined,
  mono: string,
  budget: { code: number },
): ReadCode | null {
  const note = codeNote(sp);
  if (!note || !body || color(el(spPr, "solidFill")) !== BACKGROUND) return null;
  const language = attr(note, "language");
  if (ENCODER.encode(language).length > MAX_LANGUAGE) return null;

  const lines: string[] = [];
  let size: number | null = null;
  for (const p of els(body, "p")) {
    let line = "";
    const runs: [string, string | null][] = [];
    for (const child of p.children) {
      if (child.name === "pPr") continue;
      if (child.name !== "r" && child.name !== "endParaRPr") return null;
      const rPr = child.name === "r" ? el(child, "rPr") : child;
      const sz = number(rPr, "sz");
      size ??= sz;
      if (sz === null || sz !== size) return null;
      if (child.name === "endParaRPr") continue;
      if (attr(rPr, "b") + attr(rPr, "i") + attr(rPr, "u") !== "" || attr(el(rPr, "latin"), "typeface") !== mono) return null;
      const t = el(child, "t");
      const text = t ? deepText(t) : "";
      line += text;
      runs.push([text, color(el(rPr, "solidFill"))]);
    }
    const length = ENCODER.encode(line).length;
    budget.code -= length;
    if (length > MAX_LINE || budget.code < 0 || !isHighlighted(runs, line, language)) return null;
    lines.push(line);
  }
  if (size === null) return null;

  return {
    code: lines.join("\n"),
    ...(language !== "" ? { language } : {}),
    style: { fontSize: fromHundredths(size) },
  };
}

/** Whether these are the runs the writer makes of the line: text and colour. */
function isHighlighted(runs: [string, string | null][], line: string, language: string): boolean {
  const tokens = SyntaxHighlighter.tokenize(line, language === "" ? null : language).filter((t) => t.text !== "");
  return (
    tokens.length === runs.length &&
    tokens.every((t, i) => runs[i]![0] === t.text && runs[i]![1] === "#" + SyntaxHighlighter.colorFor(t.kind))
  );
}

function codeNote(sp: XmlNode): XmlNode | undefined {
  for (const ext of els(el(el(el(sp, "nvSpPr"), "nvPr"), "extLst"), "ext")) {
    const note = attr(ext, "uri") === CODE_EXT_URI ? el(ext, "code") : undefined;
    if (note) return note;
  }
  return undefined;
}
