import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { PptxWriter } from "../src/writer/pptx-writer";
import { PptxReader } from "../src/reader/pptx-reader";
import * as zip from "../src/zip";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/writer-share.json", import.meta.url), "utf8"));
for (const row of fixture.cases) {
  it(`stores pictures once with stable first-use names: ${row.name}`, () => {
    const bytes = new PptxWriter().toBytes(row.deck);
    const parts = zip.unzipSync(bytes);
    expect(Object.keys(parts).filter(n => n.startsWith("ppt/media/"))).toEqual(row.parts);
    const { id: _id, ...read } = new PptxReader().fromBytes(bytes);
    expect(read).toEqual(fixture.baseline.node.reads[row.name]);
    for (const [name, part] of Object.entries(parts)) {
      if (!/^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/.test(name)) continue;
      const matches = [...new TextDecoder().decode(part).matchAll(/Id="(rIdImage\d+)"[^>]*Target="(\.\.\/media\/[^\"]+)"/g)];
      expect(new Set(matches.map(m => m[1])).size).toBe(matches.length);
      for (const match of matches) expect(parts).toHaveProperty("ppt/" + match[2]!.slice(3));
    }
    if (row.name === "noRepeat") expect(Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, createHash("sha256").update(part).digest("hex")]))).toEqual(fixture.baseline.node.parts);
  });
}
it("resets picture staging on every write", () => {
  const writer = new PptxWriter();
  for (const row of [fixture.cases[0], fixture.cases[1], fixture.cases[0]]) expect(writer.toBytes(row.deck)).toEqual(new PptxWriter().toBytes(row.deck));
});
it("decodes and fingerprints an inline source only once", () => {
  const real = Buffer.from;
  let decodes = 0;
  const from = vi.spyOn(Buffer, "from").mockImplementation(((...args: Parameters<typeof Buffer.from>) => {
    if ((args as unknown[])[1] === "base64") decodes++;
    return Reflect.apply(real, Buffer, args);
  }) as typeof Buffer.from);
  const hash = vi.spyOn(zip, "crc32");
  try {
    new PptxWriter().toBytes(fixture.cases[0].deck);
    expect(decodes).toBe(1);
    expect(hash).toHaveBeenCalledTimes(1);
  } finally { from.mockRestore(); hash.mockRestore(); }
});
it("compares bytes even when fingerprints collide", () => {
  const spy = vi.spyOn(zip, "crc32").mockReturnValue(0);
  try {
    const parts = zip.unzipSync(new PptxWriter().toBytes(fixture.cases[1].deck));
    expect(Object.keys(parts).filter(n => n.startsWith("ppt/media/"))).toHaveLength(2);
    expect(parts["ppt/media/image1.png"]).not.toEqual(parts["ppt/media/image2.png"]);
  } finally { spy.mockRestore(); }
});
