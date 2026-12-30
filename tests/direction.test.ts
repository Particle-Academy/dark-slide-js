import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, unzipSync } from "../src";
import { Schema } from "../src/schema/schema";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
interface Case {
  effect: string;
  direction: string | null;
  from: string;
  file: string;
  read?: string;
}

/**
 * Which side each `direction` comes from, for a slide transition and for the two
 * entrances that have one: what the file holds, and what it reads back as. One
 * table for the PHP, Node and Python engines.
 */
const FILE = join(__dirname, "fixtures", "direction-cases.json");
const { cases } = JSON.parse(readFileSync(FILE, "utf8")) as { cases: Case[] };

describe("a direction comes from the side it names", () => {
  for (const c of cases) {
    it(`${c.effect} ${c.direction ?? "unstated"}, from the ${c.from}`, () => {
      const way = c.direction === null ? {} : { direction: c.direction };
      const slide: Any = { id: "s", elements: [] };
      if (c.effect === "slide") {
        slide.transition = { kind: "slide", ...way };
      } else {
        slide.elements.push({ id: "e", type: "shape", shape: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, animation: { effect: c.effect, ...way } });
      }
      const bytes = Agent.toBytes({ id: "d", title: "D", theme: { name: "default" }, slides: [slide] } as Any);
      const read = (Agent.read(bytes) as Any).slides[0];

      expect(new TextDecoder().decode(unzipSync(bytes)["ppt/slides/slide1.xml"])).toContain(c.file);
      expect((c.effect === "slide" ? read.transition : read.elements[0].animation).direction).toBe(c.read ?? c.direction);
    });
  }

  it("says in the schema what each direction means", () => {
    expect(JSON.stringify(Schema.jsonSchema()).split(Schema.DIRECTIONS_MEAN).length - 1).toBe(2);
  });

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "direction-cases.json");
    if (!existsSync(theirs)) return;
    expect(JSON.parse(readFileSync(FILE, "utf8"))).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
