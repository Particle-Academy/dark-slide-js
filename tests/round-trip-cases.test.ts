import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../src";
import { roundTripDeck, roundTripFixture } from "./support/round-trip";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/**
 * Write a deck, read it, write that, read it again: the first read carries every
 * field the file holds, and the second is the first. The PHP and Python engines
 * run the same cases.
 */
describe("a written deck reads back", () => {
  const fixture = roundTripFixture();

  fixture.cases.forEach((c, n) => {
    it(`keeps ${c.field} #${n}`, () => {
      const authored = roundTripDeck(c);
      expect(Agent.validate(authored)).toEqual([]);

      const first = Agent.read(Agent.toBytes(authored)) as Any;

      // A null says the key must not be there.
      const check = (want: Any, got: Any, where: string): void => {
        for (const [key, value] of Object.entries(want ?? {})) expect(got[key] ?? null, `${where}.${key}`).toEqual(value);
      };
      check(c.read.slide, first.slides[0], "slide");
      check(c.read.theme, first.theme, "theme");
      check(c.read.deck, first, "deck");
      if (c.read.elements) {
        expect(first.slides[0].elements).toHaveLength(c.read.elements.length);
        c.read.elements.forEach((want, i) => check(want, first.slides[0].elements[i], `elements.${i}`));
      }

      expect(Agent.validate(first)).toEqual([]);
      expect(Agent.read(Agent.toBytes(first))).toEqual(first);
    });
  });

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "round-trip-cases.json");
    if (!existsSync(theirs)) return;
    expect(fixture).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
