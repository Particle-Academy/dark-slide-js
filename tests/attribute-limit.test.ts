import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Agent, ArchiveRefused, unzipSync } from "../src";
import { checkTags } from "../src/zip/tag-limit";
import { zipSync } from "../src/zip/zip-writer";

/**
 * How many attributes one XML element of a file may have, and how much work its namespaces
 * may be. The cases are in
 * tests/fixtures/attribute-limit-cases.json, one file for the PHP, Node and Python
 * engines of Last Word and Dark Slide.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const fixture: Any = JSON.parse(readFileSync(new URL("./fixtures/attribute-limit-cases.json", import.meta.url), "utf8"));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function part(c: Any, count: number): Uint8Array {
  const attributes = Array.from({ length: count }, (_, i) => c.attribute.replaceAll("#", String(i + 1))).join("");
  const xml: string = c.before + (c.open + attributes + c.close).repeat(c.elements) + c.after;
  if (c.encoding === "utf-8") return encoder.encode(xml);
  if (c.encoding === "latin-1") return new Uint8Array(Buffer.from(xml, "latin1"));
  const bytes = Buffer.from("\uFEFF" + xml, "utf16le");
  return new Uint8Array(c.encoding === "utf-16be" ? bytes.swap16() : bytes);
}

/** The file with `count` attributes on the first element of one part, its own included. */
function widen(file: Uint8Array, name: string, count: number): Uint8Array {
  return zipSync(Object.entries(unzipSync(file)).map(([path, data]) => {
    if (path !== name) return { name: path, data };
    const xml = decoder.decode(data);
    const tag = /<[A-Za-z][^>]*?(?=\/?>)/.exec(xml)!;
    const at = tag.index + tag[0].length;
    const more = Array.from({ length: count - (tag[0].split("=").length - 1) }, (_, i) => ` more${i}="1"`).join("");
    return { name: path, data: encoder.encode(xml.slice(0, at) + more + xml.slice(at)) };
  }));
}

function answer(work: () => unknown): Any {
  try {
    work();
  } catch (e) {
    if (e instanceof ArchiveRefused) return [e.reason, e.limit, e.max, e.actual];
    throw e;
  }
  return "ok";
}

const over = ["archive_limit", "maxAttributes", 256, 257];
const answers: Any = { ok: "ok", limit: over, encoding: ["archive_unsupported", null, null, null] };

describe("the attributes of one element", () => {
  for (const c of fixture.cases) {
    it(`are counted as they are written: ${c.name}`, () => {
      expect(answer(() => checkTags(part(c, 256), 256, Infinity))).toEqual(answers[c.at256]);
      expect(answer(() => checkTags(part(c, 257), 256, Infinity))).toEqual(answers[c.at257]);
      if (c.at257 === "limit") expect(answer(() => checkTags(part(c, 257), 257, Infinity))).toBe("ok");
    });
  }

  it("say which limit, its value and what the file needs", () => {
    expect(() => checkTags(encoder.encode(`<a${' a="1"'.repeat(1500)}/>`), 1000, Infinity)).toThrow(
      "Source archive refused: archive_limit (maxAttributes is 1,000; this file needs at least 1,500)",
    );
  });

  const long: Record<string, () => string> = {
    attributes: () => `<a${' a="1"'.repeat(1000000)}/>`,
    "tags in a comment": () => `<r><!--${`<a${' a="1"'.repeat(300)}/>`.repeat(3000)}--></r>`,
    "tags in CDATA sections": () => `<r>${`<![CDATA[<a${' a="1"'.repeat(300)}/>]]>`.repeat(3000)}</r>`,
    blanks: () => `<a${" ".repeat(5000000)}/>`,
    "a name": () => `<a ${"a".repeat(5000000)}/>`,
    "an open quote": () => `<a${' a="1"'.repeat(200)} a="${" ".repeat(5000000)}`,
    signs: () => "<".repeat(5000000),
  };
  for (const [name, xml] of Object.entries(long)) {
    it(`are counted in the time the part's length takes: ${name}`, () => {
      const bytes = encoder.encode(xml());
      const start = performance.now();
      answer(() => checkTags(bytes, 256, Infinity));
      expect(performance.now() - start).toBeLessThan(3000);
    });
  }
});

const file = new Uint8Array(readFileSync(new URL("./fixtures/foreign-libreoffice.pptx", import.meta.url)));

const files: Record<string, Uint8Array> = { pptx: file };

describe("a file with an element past the limit", () => {
  for (const name of fixture.parts.pptx) {
    it(`is refused, and read when told: ${name}`, () => {
      const past = widen(file, name, 257);
      expect(Agent.read(widen(file, name, 256))).toEqual(Agent.read(file));
      expect(answer(() => Agent.read(past))).toEqual(over);
      expect(Agent.read(past, { limits: { maxAttributes: 257 } })).toEqual(Agent.read(file));
    });
  }

  it("is not converted, and is when told", () => {
    const past = widen(file, "[Content_Types].xml", 257);
    expect(answer(() => Agent.convertTemplate(past))).toEqual(over);
    expect(answer(() => Agent.convertTemplate(past, null, { limits: { maxAttributes: 257 } }))).toBe("ok");
  });
});

function pieces(list: [text: string, times: number][], encoding = "utf-8"): Uint8Array {
  const xml = list.map(([text, times]) => (text.includes("#") ? Array.from({ length: times }, (_, i) => text.replaceAll("#", String(i + 1))).join("") : text.repeat(times))).join("");
  return encoding === "utf-8" ? encoder.encode(xml) : new Uint8Array(Buffer.from("\uFEFF" + xml, "utf16le"));
}

/** The file with other bytes for one part. */
function replaced(file: Uint8Array, name: string, data: Uint8Array): Uint8Array {
  return zipSync(Object.entries(unzipSync(file)).map(([path, bytes]) => ({ name: path, data: path === name ? data : bytes })));
}

describe("the namespace declarations in scope", () => {
  for (const c of fixture.namespaces) {
    it(`are added up: ${c.name}`, () => {
      const data = pieces(c.pieces, c.encoding);
      expect(checkTags(data, 256, c.lookups)).toBe(c.lookups);
      expect(checkTags(data, 256, c.lookups + 5, 5)).toBe(c.lookups + 5);
      expect(answer(() => checkTags(data, 256, c.lookups - 1))).toEqual(["archive_limit", "maxNamespaceLookups", c.lookups - 1, c.lookups]);
    });
  }

  for (const [kind, name] of [["pptx", "ppt/slides/slide1.xml"], ["pptx", "ppt/slides/_rels/slide1.xml.rels"]] as const) {
    it(`refuse a part that would keep a parser busy: ${name}`, () => {
      const file = replaced(files[kind]!, name, pieces(fixture.hostile.pieces));
      expect(answer(() => Agent.read(file)).slice(0, 3)).toEqual(["archive_limit", "maxNamespaceLookups", 250000000]);
    });
  }

  for (const kind of ["pptx"]) {
    it(`are counted over all the parts of a file, and read past the limit when told: ${kind}`, () => {
      const file = files[kind]!;
      const all: number = fixture.lookups[kind];
      expect(Agent.read(file, { limits: { maxNamespaceLookups: all } })).toEqual(Agent.read(file));
      expect(answer(() => Agent.read(file, { limits: { maxNamespaceLookups: all - 1 } }))).toEqual(["archive_limit", "maxNamespaceLookups", all - 1, all]);
    });
  }
});

/** A deck whose slides all name the first one's notes, with a part of 12,120,000 lookups in the place of `part`. */
function shared(slides: number, part: string): Uint8Array {
  let bytes = Agent.toBytes({ id: "d", title: "T", theme: { name: "default" }, slides: Array.from({ length: slides }, (_, i) => ({ id: `s${i + 1}`, layout: "blank", notes: "N", elements: [] })) } as Any);
  for (let i = 2; i <= slides; i++) {
    const rels = `ppt/slides/_rels/slide${i}.xml.rels`;
    const text = new TextDecoder().decode(unzipSync(bytes)[rels]);
    bytes = replaced(bytes, rels, encoder.encode(text.replace(`notesSlide${i}.xml`, "notesSlide1.xml")));
  }
  expect(unzipSync(bytes)[part]).toBeDefined();
  return replaced(bytes, part, pieces([["<r", 1], [' xmlns:n#="u"', 200], [">", 1], ["<a/>", 60400], ["</r>", 1]]));
}

describe("a part that many slides name", () => {
  const options = { limits: { maxNamespaceLookups: 30000000 } };

  it("counts once when it is parsed once", () => {
    for (const part of ["ppt/slideLayouts/slideLayout1.xml", "ppt/slideMasters/slideMaster1.xml"]) {
      expect(Agent.read(shared(4, part), options).slides).toHaveLength(4);
    }
  });

  it("counts each time when it is parsed for each slide", () => {
    const part = "ppt/notesSlides/notesSlide1.xml";
    expect(Agent.read(shared(2, part), options).slides).toHaveLength(2);
    expect(answer(() => Agent.read(shared(4, part), options)).slice(0, 3)).toEqual(["archive_limit", "maxNamespaceLookups", 30000000]);
  });
});
