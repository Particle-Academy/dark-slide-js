import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../src";
import { Schema } from "../src/schema/schema";
import { STYLE_KEYS } from "../src/table/table-resolver";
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

  it("has a case for every field of the deck, or says why it is lost", () => {
    // So that a field added to the schema cannot be written and quietly not read.
    const known = new Set([...fixture.cases.map((c) => c.field), ...Object.keys(fixture.notRecoverable)]);
    const schema = (Schema.jsonSchema() as Any).properties;
    const slide = schema.slides.items.properties;
    const element = slide.elements.items.properties;
    const keys = (of: Any, ...without: string[]): string[] => Object.keys(of).filter((k) => !without.includes(k));
    const missing: string[] = [];
    const need = (names: readonly string[], ...under: string[]): void => {
      for (const name of names) {
        if (!under.some((u) => known.has(`${u}.${name}`))) missing.push(under.map((u) => `${u}.${name}`).join(" or "));
      }
    };
    // Those that hold other fields are covered by what they hold.
    need(keys(schema, "theme", "slides"), "deck");
    need([...keys(schema.theme.properties), "defaultTransition"], "theme");
    need(keys(slide, "elements", "background", "transition"), "slide");
    need(keys(slide.background.properties), "background");
    need(keys(slide.transition.properties), "transition");
    need(
      [...keys(element, "style", "animation"), "crop", "image", "items"],
      ...["element", "text", "image", "shape", "code", "table", "chart", "composite"],
    );
    need(keys(element.animation.properties), "animation");
    need(keys(element.style.properties), "style");
    need(keys(element.columns.items.properties, "key", "label", "width"), "column");
    need([...STYLE_KEYS, "colSpan", "rowSpan"], "cell");

    expect(missing).toEqual([]);
    expect(known.size).toBeGreaterThan(100);
  });

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "round-trip-cases.json");
    if (!existsSync(theirs)) return;
    expect(fixture).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
