import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../src";
import { readBackBytes, readBackCases } from "./support/read-back-package";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/**
 * What read() makes of slide XML other programs write, from the fixture the PHP
 * and Python engines run too: one table of answers for all three.
 */
describe("reads slides other programs write", () => {
  for (const c of readBackCases()) {
    it(c.name, () => {
      const deck = Agent.read(readBackBytes(c)) as Any;
      const slide = deck.slides[0];

      if (c.expect.ids) expect(slide.elements.map((e: Any) => e.id)).toEqual(c.expect.ids);
      if (c.expect.elements) expect(slide.elements).toEqual(c.expect.elements);
      // Listed keys must match; a null says the key must not be there.
      (c.expect.has ?? []).forEach((keys, i) => {
        for (const [key, value] of Object.entries(keys)) {
          expect(slide.elements[i][key] ?? null, `element ${i} ${key}`).toEqual(value);
        }
      });
      for (const [key, value] of Object.entries(c.expect.slide ?? {})) {
        expect(slide[key] ?? null, `slide ${key}`).toEqual(value);
      }

      // Whatever came out is a deck we accept, and writing it settles it.
      expect(Agent.validate(deck)).toEqual([]);
      // (`settles: false`: the file says something our files cannot hold.)
      const again = Agent.read(Agent.toBytes(deck));
      if (c.expect.settles ?? true) {
        expect(again).toEqual(deck);
      } else {
        expect(again).not.toEqual(deck);
        expect(Agent.read(Agent.toBytes(again))).toEqual(again);
      }
    });
  }

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "read-back-cases.json");
    if (!existsSync(theirs)) return;
    const mine = join(__dirname, "fixtures", "read-back-cases.json");
    expect(JSON.parse(readFileSync(mine, "utf8"))).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
