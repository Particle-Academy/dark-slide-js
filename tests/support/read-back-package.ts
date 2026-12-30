import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Agent } from "../../src";
import { unzipSync, zipSync } from "../../src/zip";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface ReadBackCase {
  name: string;
  tree: string;
  background?: string;
  tail?: string;
  rels?: { id: string; type: string; target: string; mode?: string }[];
  /** base64, by file name under ppt/media */
  media?: Record<string, string>;
  /** text, by part name */
  parts?: Record<string, string>;
  limits?: Record<string, number>;
  expect: {
    ids?: string[];
    elements?: Record<string, Any>[];
    has?: Record<string, Any>[];
    slide?: Record<string, Any>;
    deck?: Record<string, Any>;
    settles?: boolean;
  };
}

const FILE = join(__dirname, "..", "fixtures", "read-back-cases.json");

/** The slides other programs write, shared with the PHP and Python engines. */
export function readBackCases(): ReadBackCase[] {
  return (JSON.parse(readFileSync(FILE, "utf8")) as { cases: ReadBackCase[] }).cases;
}

/** One slide's raw XML in an otherwise ordinary package. */
export function readBackBytes(c: ReadBackCase): Uint8Array {
  const slide =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld' +
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
    ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"' +
    ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"' +
    ' xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"' +
    ' xmlns:ds="urn:particle-academy:dark-slide">' +
    `<p:cSld>${c.background ?? ""}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
    `${c.tree}</p:spTree></p:cSld>${c.tail ?? ""}</p:sld>`;
  const rels = (c.rels ?? [])
    .map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${r.target}"${r.mode ? ` TargetMode="${r.mode}"` : ""}/>`)
    .join("");

  const base = unzipSync(
    Agent.toBytes({ id: "base", title: "Base", theme: { name: "default" }, slides: [{ id: "s1", layout: "blank", elements: [] }] }),
  );
  const relsPart = "ppt/slides/_rels/slide1.xml.rels";
  const parts: Record<string, Uint8Array> = {
    ...base,
    "ppt/slides/slide1.xml": utf8(slide),
    [relsPart]: utf8(new TextDecoder().decode(base[relsPart]!).replace("</Relationships>", rels + "</Relationships>")),
  };
  for (const [name, b64] of Object.entries(c.media ?? {})) parts["ppt/media/" + name] = new Uint8Array(Buffer.from(b64, "base64"));
  for (const [name, text] of Object.entries(c.parts ?? {})) parts[name] = utf8(text);
  return zipSync(Object.entries(parts).map(([name, data]) => ({ name, data })));
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
