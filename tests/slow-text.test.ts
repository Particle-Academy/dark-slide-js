import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, unzipSync, zipSync } from "../src";
import { phpTrim } from "../src/util";
import { rawAttribute, rawBetween, rawTag } from "../src/reader/raw-part";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Planted {
  name: string;
  part: string;
  find: string;
  before: string;
  repeat: string;
  after: string;
  cut?: boolean;
  same?: boolean;
}

const fixture = JSON.parse(readFileSync(join(__dirname, "fixtures", "slow-text-cases.json"), "utf8")) as {
  characters: number;
  seconds: number;
  read: Planted[];
  write: { name: string; deck: Any }[];
};
const LONG = " ".repeat(fixture.characters);

const plain = (): Uint8Array =>
  Agent.toBytes({ id: "s", title: "T", theme: { name: "default" }, slides: [{ id: "s1", layout: "blank", elements: [] }] });

function plant(c: Planted): Uint8Array {
  const parts = unzipSync(plain());
  const xml = new TextDecoder().decode(parts[c.part]!);
  const at = xml.indexOf(c.find);
  expect(at).toBeGreaterThan(0);
  const long = c.repeat.repeat(Math.floor(fixture.characters / c.repeat.length));
  parts[c.part] = new TextEncoder().encode(xml.slice(0, at) + c.before + long + c.after + (c.cut ? "" : xml.slice(at + c.find.length)));
  return zipSync(Object.entries(parts).map(([name, data]) => ({ name, data })));
}

function seconds(run: () => void): number {
  const from = performance.now();
  run();
  return (performance.now() - from) / 1000;
}

/**
 * Text from a file, or in a deck somebody else wrote, must not be able to keep a
 * pattern busy: a hundred thousand spaces used to take seconds. A long run is
 * planted in a whole deck, and the whole deck is read or written.
 */
describe("a long run of text", () => {
  it.each(fixture.read)("reads quickly: $name", (c) => {
    const bytes = plant(c);
    let deck: unknown;
    expect(seconds(() => (deck = Agent.read(bytes)))).toBeLessThan(fixture.seconds);
    if (c.same) expect(deck).toEqual(Agent.read(plain()));
  });

  it.each(fixture.write)("writes quickly: $name", (c) => {
    const deck = JSON.parse(JSON.stringify(c.deck).replaceAll("{{long}}", LONG));
    let bytes = new Uint8Array();
    expect(seconds(() => (bytes = Agent.toBytes(deck)))).toBeLessThan(fixture.seconds);
    expect((Agent.read(bytes) as Any).slides).toHaveLength(1);
  });

  it("is quickly trimmed in the name of a font", () => {
    const deck = Agent.read(plain());
    const write = (): unknown => Agent.toBytes(deck as Any, { fonts: { [`a${LONG}b`]: {} } } as Any);
    expect(seconds(() => expect(write).toThrow(/no font files/))).toBeLessThan(fixture.seconds);
  });

  it("runs the same cases as the PHP engine", () => {
    const srcRoot = process.env.DARK_SLIDE_PHP_SRC ?? join(__dirname, "..", "..", "dark-slide", "src");
    const theirs = join(srcRoot, "..", "tests", "fixtures", "slow-text-cases.json");
    if (!existsSync(theirs)) return;
    expect(fixture).toEqual(JSON.parse(readFileSync(theirs, "utf8")));
  });
});

describe("what replaced the slow patterns", () => {
  it("trims what PHP's trim() does, from both ends only", () => {
    expect(phpTrim(" \t\n\r\0\x0Ba \t b\x0B\0\r\n\t ")).toBe("a \t b");
    expect(phpTrim("\f\u00a0a\u00a0\f")).toBe("\f\u00a0a\u00a0\f");
    expect(phpTrim(" \n ")).toBe("");
    expect(phpTrim("")).toBe("");
  });

  it("finds a tag, an attribute and what stands between two tags", () => {
    expect(rawTag('<p:sldSzX/><p:sldSz cx="1"/>', "p:sldSz")).toBe('<p:sldSz cx="1"/>');
    expect(rawTag('<p:sldSz cx="1"', "p:sldSz")).toBeNull();
    expect(rawAttribute('<p:font a="1"/><p:font typeface="Inter" b="2"/>', "p:font", "typeface")).toBe("Inter");
    expect(rawAttribute('<p:font xtypeface="Inter"/>', "p:font", "typeface")).toBeNull();
    expect(rawAttribute('<p:font typeface="Inter', "p:font", "typeface")).toBeNull();
    expect(rawBetween("<a>1</a><a>2</a><a>3", "<a>", "</a>")).toEqual(["1", "2"]);
  });
});
