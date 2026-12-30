/**
 * Looks things up in a part's text without parsing it.
 *
 * One pattern for a whole tag, `<name[^>]*attribute="…"`, starts over at every
 * `<name` in the text, so a part that repeats the tag without the attribute takes
 * quadratic time. These walk the text once.
 */

/** The first `<name …>`, or null when there is none or it is never closed. */
export function rawTag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}\\b[^>]*`).exec(xml);
  return m && xml[m.index + m[0].length] === ">" ? m[0] + ">" : null;
}

/** An attribute as written, of the first `<name …>` that states it. */
export function rawAttribute(xml: string, name: string, attribute: string): string | null {
  const stated = new RegExp(`^[^]*\\b${attribute}="`);
  for (const tag of xml.matchAll(new RegExp(`<${name}\\b[^>]*`, "g"))) {
    const m = stated.exec(tag[0]);
    if (!m) continue;
    const from = tag.index! + m[0].length;
    const end = xml.indexOf('"', from);
    return end < 0 ? null : xml.slice(from, end);
  }
  return null;
}

/** What stands between each pair of these two tags. */
export function rawBetween(xml: string, open: string, close: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const from = xml.indexOf(open, at);
    const end = from < 0 ? -1 : xml.indexOf(close, from + open.length);
    if (end < 0) return out;
    out.push(xml.slice(from + open.length, end));
    at = end + close.length;
  }
}
