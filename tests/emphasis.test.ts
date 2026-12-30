import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MarkdownInline } from "../src/helpers/markdown-inline";

/**
 * What starts and ends emphasis, and what is only a star. One table for the PHP,
 * Node and Python engines.
 */
const FILE = join(__dirname, "fixtures", "emphasis-cases.json");
const table = JSON.parse(readFileSync(FILE, "utf8")) as { cases: { text: string; runs: [string, string][] }[] };

describe("emphasis", () => {
  for (const c of table.cases) {
    it(`marks ${JSON.stringify(c.text)}`, () => {
      const runs = MarkdownInline.tokenize(c.text).map((r) => [r.text, (r.b ? "b" : "") + (r.i ? "i" : "") + (r.code ? "c" : "")]);
      expect(runs).toEqual(c.runs);
    });
  }

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "emphasis-cases.json");
    if (!existsSync(theirs)) return;
    expect(table).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
