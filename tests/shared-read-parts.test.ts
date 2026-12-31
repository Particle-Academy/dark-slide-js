import { afterEach, expect, it, vi } from "vitest";
import { Agent } from "../src";
import { PptxReader } from "../src/reader/pptx-reader";
import * as xml from "../src/reader/xml";
import { unzipSync, zipSync } from "../src/zip";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Parts = Record<string, Uint8Array>;
function change(bytes: Uint8Array, edit: (parts: Parts) => void): Uint8Array {
  const parts = unzipSync(bytes);
  edit(parts);
  return zipSync(Object.entries(parts).map(([name, data]) => ({ name, data })));
}
function shared(notes = "Shared notes", points = 2): Uint8Array {
  return change(Agent.toBytes({ id: "shared", title: "Shared parts", theme: { name: "default" },
    slides: [1, 2, 3].map((i) => ({ id: `s${i}`, layout: "blank", notes, elements: [{
      id: `chart-${i}`, type: "chart", x: .1, y: .1, w: .8, h: .6,
      option: { xAxis: { data: Array.from({ length: points }, (_, n) => `Point ${n + 1}`) },
        series: [{ type: "bar", data: Array.from({ length: points }, (_, n) => n + 1) }] },
    }] })),
  }), (parts) => {
    for (const i of [1, 2, 3]) {
      const name = `ppt/slides/_rels/slide${i}.xml.rels`;
      parts[name] = encoder.encode(decoder.decode(parts[name]).replace(/notesSlides\/notesSlide\d+\.xml/g, "notesSlides/notesSlide1.xml")
        .replace(/charts\/chart\d+\.xml/g, "charts/chart1.xml"));
    }
  });
}
function watch(bytes: Uint8Array) {
  const parts = unzipSync(bytes);
  const notes = decoder.decode(parts["ppt/notesSlides/notesSlide1.xml"]);
  const chart = decoder.decode(parts["ppt/charts/chart1.xml"]);
  const spy = vi.spyOn(xml, "parseXml");
  return () => ({ notes: spy.mock.calls.filter(([s]) => s === notes).length,
    chart: spy.mock.calls.filter(([s]) => s === chart).length });
}
function slides(bytes: Uint8Array, options = {}) {
  return new PptxReader().fromBytes(bytes, options).slides as Array<{
    notes?: string; elements: Array<{ option: { series: Array<{ data: number[]; itemStyle?: { color: string } }> } }>;
  }>;
}
afterEach(() => vi.restoreAllMocks());

it("parses shared notes and chart parts once per read", () => {
  const bytes = shared(); const counts = watch(bytes);
  for (const slide of slides(bytes)) {
    expect(slide.notes).toBe("Shared notes");
    expect(slide.elements[0]!.option.series[0]!.data).toEqual([1, 2]);
  }
  expect(counts()).toEqual({ notes: 1, chart: 1 });
});

it("caches malformed shared parts without changing their fallback", () => {
  const bytes = change(shared(), (p) => {
    p["ppt/notesSlides/notesSlide1.xml"] = encoder.encode("<notes>");
    p["ppt/charts/chart1.xml"] = encoder.encode("<chart>");
  });
  const counts = watch(bytes);
  for (const slide of slides(bytes)) { expect(slide.notes).toBeUndefined(); expect(slide.elements).toEqual([]); }
  expect(counts()).toEqual({ notes: 1, chart: 1 });
});

it("resolves one parsed chart independently for each slide colour map", () => {
  const bytes = change(shared(), (p) => {
    let theme = decoder.decode(p["ppt/theme/theme1.xml"]);
    for (const [slot, value] of [["accent1", "111111"], ["accent2", "222222"]])
      theme = theme.replace(new RegExp(`<a:${slot}>.*?</a:${slot}>`, "s"), `<a:${slot}><a:srgbClr val="${value}"/></a:${slot}>`);
    p["ppt/theme/theme1.xml"] = encoder.encode(theme);
    p["ppt/charts/chart1.xml"] = encoder.encode(decoder.decode(p["ppt/charts/chart1.xml"])
      .replace(/<a:srgbClr val="[0-9A-Fa-f]+"\s*\/>/g, '<a:schemeClr val="accent1"/>'));
    const map = '<p:clrMapOvr><a:overrideClrMapping accent1="accent2"/></p:clrMapOvr>';
    let slide = decoder.decode(p["ppt/slides/slide2.xml"]);
    slide = slide.includes("<p:clrMapOvr>") ? slide.replace(/<p:clrMapOvr>.*?<\/p:clrMapOvr>/s, map) : slide.replace("</p:sld>", map + "</p:sld>");
    p["ppt/slides/slide2.xml"] = encoder.encode(slide);
  });
  const counts = watch(bytes);
  expect(slides(bytes).map((s) => s.elements[0]!.option.series[0]!.itemStyle!.color)).toEqual(["#111111", "#222222", "#111111"]);
  expect(counts().chart).toBe(1);
});

it("resets shared parts between reads on the same reader", () => {
  const reader = new PptxReader();
  const first = reader.fromBytes(shared("First"));
  const second = reader.fromBytes(shared("Second"));
  expect((first.slides as Array<{ notes: string }>)[0]!.notes).toBe("First");
  expect((second.slides as Array<{ notes: string }>)[0]!.notes).toBe("Second");
});

it("charges blank points on every chart reference", () => {
  const bytes = change(shared("Notes", 1), (p) => {
    p["ppt/charts/chart1.xml"] = encoder.encode(decoder.decode(p["ppt/charts/chart1.xml"])
      .replace(/(<c:val>.*?<c:ptCount val=")\d+("\s*\/?>)/s, "$13$2"));
  });
  expect(slides(bytes, { limits: { maxBlankChartPoints: 1 } }).map((s) => s.elements[0]!.option.series[0]!.data)).toEqual([[1, 0], [1], [1]]);
});

it("still charges the archive on every shared-part reference", () => {
  const bytes = shared();
  // Find this fixture's exact boundary without coupling the test to writer metadata.
  let low = 0, high = 10000;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    try { slides(bytes, { limits: { maxNamespaceLookups: mid } }); high = mid; } catch { low = mid; }
  }
  const archiveRead = vi.spyOn(PptxReader.prototype as never, "getPart" as never);
  slides(bytes, { limits: { maxNamespaceLookups: high } });
  const calls = archiveRead.mock.calls as unknown as Array<[string, boolean]>;
  for (const name of ["ppt/notesSlides/notesSlide1.xml", "ppt/charts/chart1.xml"])
    expect(calls.filter(([part, again]) => part === name && again)).toHaveLength(3);
  expect(() => slides(bytes, { limits: { maxNamespaceLookups: low } })).toThrow();
});
