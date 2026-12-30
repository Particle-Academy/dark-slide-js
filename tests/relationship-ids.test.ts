import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, unzipSync } from "../src";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/**
 * Every relationship id in a part is used once, and an older file where a
 * picture shares an id with the slide's layout or notes still reads whole. One
 * table for the PHP, Node and Python engines.
 */
const FILE = join(__dirname, "fixtures", "relationship-ids.json");
const table = JSON.parse(readFileSync(FILE, "utf8")) as Any;

describe("relationship ids", () => {
  it("are used once in a part", () => {
    const rels = Object.entries(unzipSync(Agent.toBytes(table.deck))).filter(([part]) => part.endsWith(".rels"));
    const repeated = rels
      .map(([part, xml]) => [part, [...new TextDecoder().decode(xml).matchAll(/ Id="([^"]+)"/g)].map((m) => m[1])] as const)
      .filter(([, ids]) => new Set(ids).size !== ids.length);

    expect(repeated).toEqual([]);
    expect(rels.length).toBeGreaterThan(5);
  });

  it.each([
    ["a file written now", () => Agent.toBytes(table.deck)],
    ["an older file", () => new Uint8Array(Buffer.from(table.olderFile, "base64"))],
  ])("find every picture and note of %s", (_name, bytes) => {
    const pictures: Any = {};
    const notes: Any = {};
    (Agent.read(bytes()) as Any).slides.forEach((slide: Any, i: number) => {
      const id = `s${i + 1}`;
      for (const element of slide.elements) {
        if (element.type === "image") (pictures[id] ??= {})[element.id] = element.src;
      }
      if (slide.notes !== undefined) notes[id] = slide.notes;
    });

    expect(pictures).toEqual(table.pictures);
    expect(notes).toEqual(table.notes);
  });

  it("run the same table as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "relationship-ids.json");
    if (!existsSync(theirs)) return;
    expect(table).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
