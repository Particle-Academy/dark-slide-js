import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, ArchiveRefused, DEFAULT_LIMITS, unzipSync } from "../src";
import { limitsFrom } from "../src/limits";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/**
 * The limits an app can set, and the links the writer writes. One table for the
 * PHP, Node and Python engines. What a limit on a slide's content does is in
 * `read-back-cases.json`.
 */
const FILE = join(__dirname, "fixtures", "limits-cases.json");
const table = JSON.parse(readFileSync(FILE, "utf8")) as Any;

function linkedDeck(href: string): Any {
  const box = { x: 0.1, y: 0.1, w: 0.2, h: 0.2, href };
  return {
    id: "d",
    title: "D",
    theme: { name: "default" },
    slides: [{ id: "s", elements: [{ id: "shape", type: "shape", shape: "rect", ...box }, { id: "text", type: "text", content: "words", ...box }] }],
  };
}

const bytes = new Uint8Array(Buffer.from(table.file, "base64"));
const calls: Record<string, (o: Any) => unknown> = {
  read: (o) => Agent.read(bytes, o),
  convertTemplate: (o) => Agent.convertTemplate(bytes, "template", o),
  toBytes: (o) => Agent.toBytes(linkedDeck("https://example.com/"), o),
};

function refusalOf(call: () => unknown): string | null {
  try {
    call();
  } catch (e) {
    if (e instanceof ArchiveRefused) return e.reason;
    throw e;
  }
  return null;
}

describe("the links the writer writes", () => {
  for (const c of table.links) {
    it(`${c.written ? "writes" : "leaves out"} ${JSON.stringify(c.href.slice(0, 40))} ${c.href.length} ${JSON.stringify(c.limits ?? {})}`, () => {
      const options = c.limits ? { limits: c.limits } : {};
      const out = Agent.toBytes(linkedDeck(c.href), options);
      const parts = unzipSync(out);
      const text = (name: string): string => new TextDecoder().decode(parts[name]);
      const elements = (Agent.read(out, options) as Any).slides[0].elements;

      expect(text("ppt/slides/slide1.xml").split("<a:hlinkClick").length - 1).toBe(c.written ? 2 : 0);
      expect(text("ppt/slides/_rels/slide1.xml.rels").includes("hyperlink")).toBe(c.written);
      expect(elements.map((e: Any) => e.id)).toEqual(["shape", "text"]);
      expect(elements[0].href).toBe(c.written ? c.href : undefined);
    });
  }
});

describe("limits", () => {
  it("has the defaults it documents", () => {
    expect(DEFAULT_LIMITS).toEqual(table.defaults);
    expect(limitsFrom({ limits: { maxEntries: 5 } })).toEqual({ ...table.defaults, maxEntries: 5 });
  });

  it("refuses a file past an archive limit, wherever it comes in", () => {
    for (const [name, call] of Object.entries(calls)) {
      for (const [limit, value] of name === "toBytes" ? [] : Object.entries(table.archive)) {
        expect(refusalOf(() => call({ limits: { [limit]: value } })), `${name} ${limit}`).toBe("archive_limit");
      }
      expect(refusalOf(() => call({})), name).toBeNull();
    }
  });

  it("refuses a limit it does not know, or that is not a whole number", () => {
    for (const [name, call] of Object.entries(calls)) {
      for (const limits of [...table.refused, "none", { constructor: 1 }]) {
        expect(refusalOf(() => call({ limits })), name + JSON.stringify(limits)).toBe("archive_limits");
      }
    }
  });

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "limits-cases.json");
    if (!existsSync(theirs)) return;
    expect(table).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
