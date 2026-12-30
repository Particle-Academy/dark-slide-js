const SCHEMES = ["http", "https", "mailto", "tel"];

const ENCODER = new TextEncoder();

/**
 * Whether an element's `href` is http, https, mailto, tel or an address without a
 * scheme. Never one with a control character in it, which a browser drops before
 * it looks at the scheme, or a space before it. The reader and the writer ask the
 * same question. Mirrors PHP `Helpers\Link`.
 *
 * @param maxLength in UTF-8 bytes
 */
export function isAllowedLink(href: string, maxLength: number): boolean {
  // eslint-disable-next-line no-control-regex
  if (href === "" || ENCODER.encode(href).length > maxLength || /^ |[\x00-\x1F\x7F]/.test(href)) return false;
  // What stands before the first colon is a scheme unless a path began.
  const scheme = /^([^:/?#]*):/.exec(href);
  return !scheme || SCHEMES.includes(scheme[1]!.toLowerCase());
}
