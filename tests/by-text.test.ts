import { expect, it } from "vitest";
import { ByText } from "../src/helpers/by-text";

it("distinguishes short, long and equal copies of source strings", () => {
  const map = new ByText<number | null>();
  const keys = ["short", "data:" + "a".repeat(20000), "data:" + "a".repeat(19999) + "b", "data:" + "a".repeat(10000) + "b" + "a".repeat(9999), "data:" + "b" + "a".repeat(19999)];
  keys.forEach((key, index) => map.add(key, index));
  keys.forEach((key, index) => {
    expect(map.get(key)).toBe(index);
    expect(map.get(Array.from(key).join(""))).toBe(index);
  });
  expect(map.size).toBe(5);
  expect(map.get("data:" + "c".repeat(20000))).toBeUndefined();
  expect(map.get("data:" + "a".repeat(20001))).toBeUndefined();
  expect(map.get("missing")).toBeUndefined();
  map.add("missing", null);
  expect(map.get("missing")).toBeNull();
});
