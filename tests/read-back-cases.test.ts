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
      const deck = Agent.read(readBackBytes(c), c.limits ? { limits: c.limits } : {}) as Any;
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
      for (const [key, value] of Object.entries(c.expect.deck ?? {})) {
        expect(deck[key] ?? null, `deck ${key}`).toEqual(value);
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

  it("does not make up points on the word of a count", () => {
    // The part says how many points a series has; only the ones it holds, and a
    // bounded number of blanks between them, are read.
    const series = '<c:ser><c:val><c:numLit><c:ptCount val="2000000000"/><c:pt idx="0"><c:v>7</c:v></c:pt></c:numLit></c:val></c:ser>';
    const deck = Agent.read(
      readBackBytes({
        name: "",
        expect: {},
        tree: '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="c"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="9" cy="9"/></p:xfrm><a:graphic><a:graphicData><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId7"/></a:graphicData></a:graphic></p:graphicFrame>',
        rels: [{ id: "rId7", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart", target: "../charts/chart1.xml" }],
        parts: {
          "ppt/charts/chart1.xml": `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart>${series.repeat(3)}</c:barChart></c:plotArea></c:chart></c:chartSpace>`,
        },
      }),
    ) as Any;

    const read = deck.slides[0].elements[0].option.series;
    expect(read.map((s: Any) => s.data.length)).toEqual([100001, 1, 1]);
    expect(read[0].data[0]).toBe(7);
  });

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "read-back-cases.json");
    if (!existsSync(theirs)) return;
    const mine = join(__dirname, "fixtures", "read-back-cases.json");
    expect(JSON.parse(readFileSync(mine, "utf8"))).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});
