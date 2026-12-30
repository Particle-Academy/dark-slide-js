import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface RoundTripCase {
  field: string;
  slide: Record<string, Any>;
  theme?: Record<string, Any>;
  metadata?: Record<string, Any>;
  deck?: Record<string, Any>;
  read: { slide?: Any; theme?: Any; deck?: Any; elements?: Any[] };
  note?: string;
}

export interface RoundTripFixture {
  cases: RoundTripCase[];
  notRecoverable: Record<string, string>;
}

export function roundTripFixture(): RoundTripFixture {
  return JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "round-trip-cases.json"), "utf8")) as RoundTripFixture;
}

export function roundTripDeck(c: RoundTripCase): Record<string, unknown> {
  return {
    id: "round-trip",
    title: "Round trip",
    theme: { name: "default", ...c.theme },
    slides: [{ id: "s1", ...c.slide }],
    ...(c.metadata ? { metadata: c.metadata } : {}),
    ...c.deck,
  };
}

/** Every case's slide in one deck, for comparing whole engines on it. */
export function allRoundTrips(): Record<string, unknown> {
  return {
    id: "all-round-trips",
    title: "All round trips",
    metadata: { author: "Parity" },
    theme: { name: "default" },
    slides: roundTripFixture().cases.map((c, i) => ({ id: `s${i}`, ...c.slide })),
  };
}
