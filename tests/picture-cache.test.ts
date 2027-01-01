import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { PptxReader } from "../src/reader/pptx-reader";

const picture = JSON.parse(readFileSync(new URL("./fixtures/reader-budget.json", import.meta.url), "utf8")).picture;
type Deck = { slides: { elements: { src?: string }[] }[] };
const bytes = (data: string) => new Uint8Array(Buffer.from(data, "base64"));
const sources = (value: unknown) => (value as Deck).slides.map(slide => slide.elements[0]?.src ?? null);
const expected = "data:image/png;base64," + picture.image;

for (const [mode, wanted] of Object.entries({ same: 1, limited: 1, key: 2, reset: 4 })) {
  it(`shares stored picture bytes without additional-use charges: ${mode}`, () => {
    const reader = new PptxReader();
    let encodes = 0;
    const real = Buffer.prototype.toString;
    const spy = vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (this: Buffer, encoding?: BufferEncoding, start?: number, end?: number) {
      if (encoding === "base64") encodes++;
      return real.call(this, encoding, start, end);
    });
    try {
      if (mode === "same" || mode === "limited") {
        const options = mode === "limited" ? { limits: { maxExpandedBytes: picture.expanded } } : {};
        expect(sources(reader.fromBytes(bytes(picture.data), options))).toEqual(Array(picture.uses).fill(expected));
      } else if (mode === "key") {
        const values = sources(reader.fromBytes(bytes(picture.two)));
        expect(values.slice(0, 6)).toEqual(Array(6).fill(expected));
        expect(values[6]).not.toBe(expected);
        expect(new Set(values.slice(6)).size).toBe(1);
      } else {
        const first = sources(reader.fromBytes(bytes(picture.data)));
        expect(sources(reader.fromBytes(bytes(picture.data)))).toEqual(first);
        const different = sources(reader.fromBytes(bytes(picture.different)));
        expect(different[0]).not.toBe(first[0]);
        expect(new Set(different).size).toBe(1);
        expect(sources(reader.fromBytes(bytes(picture.missing)))).toEqual(Array(picture.uses).fill(""));
        expect(sources(reader.fromBytes(bytes(picture.opaque)))).toEqual(Array(picture.uses).fill("data:application/octet-stream;base64,RXhhbXBsZQ=="));
      }
      expect(encodes).toBe(wanted);
    } finally {
      spy.mockRestore();
    }
  });
}
