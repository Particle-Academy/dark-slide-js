import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { Agent } from "../src/agent";
import { SourceArchive } from "../src/zip/source-archive";
import { ArchiveRefused } from "../src/exceptions";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/reader-budget.json", import.meta.url), "utf8"));
const bytes = (data: string) => new Uint8Array(Buffer.from(data, "base64"));
const archive = (extra = 0) => SourceArchive.open(bytes(fixture.data), { maxExpandedBytes: fixture.expanded + extra });
function refused(call: () => unknown): void {
  let error: unknown;
  try { call(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(ArchiveRefused);
  expect(error).toMatchObject({ reason: "archive_limit", limit: "maxExpandedBytes" });
}
it("charges additional XML uses to the configured byte budget", () => {
  const input = archive(fixture.partBytes);
  expect(input.read("payload.xml", true)).not.toBeNull();
  expect(input.read("payload.xml", true)).not.toBeNull();
  refused(() => input.read("payload.xml", true));
});
it("shares the additional-use budget between binary and XML reads", () => {
  const input = archive(fixture.partBytes);
  input.read("payload.xml", true);
  expect(input.raw("payload.xml", true)).not.toBeNull();
  refused(() => input.raw("payload.xml", true));
});
it("keeps stored first uses and borrowed metadata free", () => {
  const input = archive();
  for (let i = 0; i < 8; i++) expect(input.read("payload.xml")).not.toBeNull();
  expect(input.read("payload.xml", true)).not.toBeNull();
  expect(input.raw("asset.bin", true)).not.toBeNull();
  expect(input.read("second.xml", true)).not.toBeNull();
  expect(input.raw("missing.bin", true)).toBeNull();
});
it("starts a fresh byte-use budget for another archive", () => {
  const input = archive();
  input.read("payload.xml", true);
  refused(() => input.read("payload.xml", true));
  expect(archive().read("payload.xml", true)).not.toBeNull();
});
for (const row of fixture.apps) it(`honours the byte budget for reused ${row.name} in an app read`, () => {
  const input = bytes(row.data);
  const ordinary = Agent.read(input) as { slides: { notes?: string; elements: { type: string }[] }[] };
  expect(ordinary.slides).toHaveLength(2);
  if (row.name === "notes") expect(ordinary.slides[0]!.notes).toBe("Speaker notes.");
  else expect(ordinary.slides[0]!.elements[0]!.type).toBe(row.name === "media" ? "image" : "chart");
  refused(() => Agent.read(input, { limits: { maxExpandedBytes: row.expanded } }));
});
for (const row of fixture.pies) it(`accounts chart text without charging stored values twice: ${row.name}`, () => {
  const data = bytes(row.data);
  const ordinary = Agent.read(data) as any;
  expect(ordinary.slides[0].elements[0].option.series[0].data[0].name).toBe("Label");
  const extra = row.name === "global" ? 5 : row.name === "shared" ? 4 : 0;
  const read = () => Agent.read(data, { limits: { maxExpandedBytes: row.expanded + extra } });
  if (row.name === "stored") expect(read()).toEqual(ordinary); else refused(read);
});
