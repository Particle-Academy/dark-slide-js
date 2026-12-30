/**
 * A slide's transition and entrance animations, read back into the deck's words.
 * Mirrors PHP `Reader\SlideMotion`.
 *
 * Only what means the same thing in both places is returned. The deck knows
 * three transitions and four entrances; PowerPoint knows dozens, and one that has
 * no equivalent is left out rather than replaced by a neighbour. An effect is
 * recognised by what it DOES (the behaviours in the tree), not by its preset
 * number, because the same number is written with different contents.
 *
 * Left out, each at the place it is decided: a transition of another kind
 * (`readTransition`), an effect with no equivalent (`readEffect`), and a shape
 * whose builds do not add up to one entrance (`keptBuilds`).
 */

import type { Animation, Transition } from "../schema/types";
import { at, el, els, type XmlNode } from "./xml";

/** A time in the file is a 32-bit count of milliseconds. */
const MAX_MS = 2147483647;


const TRIGGERS = new Map<string, Animation["trigger"]>([
  ["clickEffect", "on-click"],
  ["withEffect", "with-prev"],
  ["afterEffect", "after-prev"],
]);
/** The file names the way the slide moves; the deck's left and right, the side it comes from. */
const PUSHES = new Map<string, Transition["direction"]>([
  ["", "right"],
  ["l", "right"],
  ["r", "left"],
  ["u", "up"],
  ["d", "down"],
]);
/** The filter names the edge the wipe starts from; up is from the bottom. */
const WIPES = new Map<string, Animation["direction"]>([
  ["wipe(left)", "left"],
  ["wipe(right)", "right"],
  ["wipe(down)", "up"],
  ["wipe(up)", "down"],
]);
const FLIGHTS = new Map<string, Animation["direction"]>([
  ["ppt_x 0-#ppt_w/2 #ppt_x", "left"],
  ["ppt_x 1+#ppt_w/2 #ppt_x", "right"],
  ["ppt_y 1+#ppt_h/2 #ppt_y", "up"],
  ["ppt_y 0-#ppt_h/2 #ppt_y", "down"],
]);

export interface MotionShape {
  spid: string;
  /** null for anything but text */
  paragraphs: number | null;
}

interface Target {
  spid: string;
  paragraph: number | null;
}

interface Effect {
  spid: string | null;
  paragraph: number | null;
  entrance: boolean;
  effect: Animation["effect"] | null;
  direction: Animation["direction"] | null;
  duration: number | null;
}

interface Build extends Effect {
  trigger: Animation["trigger"] | null;
  delay: number;
  begin: number;
  step: number;
}

/**
 * The slide's own transition, or null.
 *
 * The file holds one per slide and nothing else, so a deck-wide
 * `theme.defaultTransition` comes back as the same transition stated on every
 * slide that used it.
 *
 * `duration` is PowerPoint's exact one where the file has it. Otherwise only the
 * speed step is there: slow reads as 700 and fast as 250, the values that write
 * the same step again, and medium, which is what no duration writes, as none.
 */
export function readTransition(slide: XmlNode): Transition | null {
  const node = slidePart(slide, "transition");
  const child = node?.children.find((c) => c.name !== "sndAc" && c.name !== "extLst");
  if (!node || !child) return null;

  let out: Transition | null = null;
  // "Fade through black" is another transition under the same name.
  if (child.name === "fade") out = isOn(at(child, "thruBlk")) ? null : { kind: "fade" };
  if (child.name === "circle") out = { kind: "zoom" };
  if (child.name === "push") {
    const direction = PUSHES.get(at(child, "dir") ?? "");
    out = direction ? { kind: "slide", direction } : null;
  }
  if (out === null) return null;

  const spd = at(node, "spd");
  // The format's default speed is fast.
  const duration = milliseconds(at(node, "dur")) ?? (spd === "slow" ? 700 : spd === "med" ? null : 250);
  return duration === null ? out : { ...out, duration };
}

/**
 * The entrance animation of each element, by its place in `shapes`.
 *
 * @param maxDepth levels searched below a click; PowerPoint puts an effect on the second
 */
export function readAnimations(slide: XmlNode, shapes: MotionShape[], maxDepth: number): Map<number, Animation> {
  const kept = keptBuilds(readBuilds(slide, maxDepth), shapes);

  // `order` is stated only when the slide plays its elements in another order
  // than it draws them; otherwise the drawing order says it.
  const played = [...kept.keys()];
  const reordered = played.some((index, n) => n > 0 && index < played[n - 1]!);
  const out = new Map<number, Animation>();
  played.forEach((index, n) => {
    const [first, byParagraph] = kept.get(index)!;
    out.set(index, {
      effect: first.effect!,
      trigger: first.trigger!,
      ...(first.direction ? { direction: first.direction } : {}),
      duration: first.duration!,
      ...(first.delay > 0 ? { delay: first.delay } : {}),
      ...(reordered ? { order: n + 1 } : {}),
      ...(byParagraph ? { byParagraph: true } : {}),
    });
  });
  return out;
}

/**
 * The elements whose builds add up to one entrance the deck can state, in the
 * order they play: the build that starts each, and whether it goes paragraph by
 * paragraph.
 *
 * One whole-shape entrance qualifies, whatever is done to the shape after it. So
 * does one entrance per paragraph, all alike, each later one on its own click,
 * which is exactly what `byParagraph` writes. Anything else has no words here.
 */
function keptBuilds(builds: Build[], shapes: MotionShape[]): Map<number, [Build, boolean]> {
  const indexOf = new Map<string, number>();
  shapes.forEach((shape, index) => {
    if (shape.spid !== "" && !indexOf.has(shape.spid)) indexOf.set(shape.spid, index);
  });
  const bySpid = new Map<string, number[]>();
  builds.forEach((build, i) => {
    if (build.spid === null || !indexOf.has(build.spid)) return;
    const list = bySpid.get(build.spid);
    if (list) list.push(i);
    else bySpid.set(build.spid, [i]);
  });

  const byFirst = new Map<number, [number, boolean]>();
  for (const [spid, ats] of bySpid) {
    const index = indexOf.get(spid)!;
    const first = builds[ats[0]!]!;
    const entrances = ats.filter((i) => builds[i]!.entrance);
    if (first.effect === null || first.trigger === null) continue;
    if (first.paragraph === null) {
      if (entrances.length === 1) byFirst.set(ats[0]!, [index, false]);
    } else if (entrances.length === ats.length && isParagraphBuild(builds, ats, shapes[index]!.paragraphs)) {
      byFirst.set(ats[0]!, [index, true]);
    }
  }

  // A follower whose click was left out still waits for that click, so it takes
  // the click over, with the time it had already been given.
  const kept = new Map<number, [Build, boolean]>();
  const clicked = new Set<number>();
  for (const i of [...byFirst.keys()].sort((a, b) => a - b)) {
    const [index, byParagraph] = byFirst.get(i)!;
    let build = builds[i]!;
    const lead = leadOf(builds, i);
    if (
      build.trigger !== "on-click" &&
      builds[lead]!.trigger === "on-click" &&
      !clicked.has(build.step) &&
      !byFirst.has(lead) &&
      !continues(byFirst, builds, lead, shapes)
    ) {
      if (byParagraph && build.begin !== build.delay) continue;
      build = { ...build, trigger: "on-click", delay: build.begin };
    }
    clicked.add(build.step);
    kept.set(index, [build, byParagraph]);
  }
  return kept;
}

/** Where the click a build belongs to starts. */
function leadOf(builds: Build[], i: number): number {
  while (i > 0 && builds[i - 1]!.step === builds[i]!.step) i--;
  return i;
}

/**
 * Whether a build is a later paragraph of an element that was kept, so its click
 * is written even though it does not start the element.
 */
function continues(byFirst: Map<number, [number, boolean]>, builds: Build[], i: number, shapes: MotionShape[]): boolean {
  const { paragraph, spid } = builds[i]!;
  const start = paragraph === null ? undefined : byFirst.get(i - paragraph);
  return start !== undefined && start[1] && shapes[start[0]]!.spid === spid;
}

function isParagraphBuild(builds: Build[], ats: number[], paragraphs: number | null): boolean {
  if (ats.length !== paragraphs) return false;
  const first = builds[ats[0]!]!;
  return ats.every((i, n) => {
    const build = builds[i]!;
    return (
      i === ats[0]! + n &&
      build.paragraph === n &&
      build.effect === first.effect &&
      build.direction === first.direction &&
      build.duration === first.duration &&
      build.delay === first.delay &&
      (n === 0 || build.trigger === "on-click")
    );
  });
}

/** Every build in the slide's main sequence, in the order they play. */
function readBuilds(slide: XmlNode, maxDepth: number): Build[] {
  const root = el(el(el(slidePart(slide, "timing"), "tnLst"), "par"), "cTn");
  const main = els(el(root, "childTnLst"), "seq")
    .map((seq) => el(seq, "cTn"))
    .find((timeNode) => at(timeNode, "nodeType") === "mainSeq");

  const builds: Build[] = [];
  (el(main, "childTnLst")?.children ?? []).forEach((click, step) => {
    const effects: [XmlNode, number, number | null][] = [];
    for (const par of el(el(click, "cTn"), "childTnLst")?.children ?? []) effectNodes(par, 0, maxDepth, effects);
    let lead: Build | null = null;
    for (const [timeNode, wait, own] of effects) {
      const begin = wait + (own ?? 0);
      const [trigger, delay] = readTrigger(at(timeNode, "nodeType") ?? "", lead, begin, own ?? 0);
      const build: Build = { ...readEffect(timeNode), trigger: own === null ? null : trigger, delay, begin, step };
      lead ??= build;
      builds.push(build);
    }
  });
  return builds;
}

/**
 * The effect nodes below one click, each with how long the nodes around it wait
 * and how long it waits itself (null when it waits for something else).
 * PowerPoint puts a level between the click and the effect; this package does not.
 */
function effectNodes(par: XmlNode, wait: number, levels: number, found: [XmlNode, number, number | null][]): void {
  const timeNode = levels > 0 && par.name === "par" ? el(par, "cTn") : undefined;
  if (!timeNode) return;
  const condition = el(el(timeNode, "stCondLst"), "cond");
  const own = !condition ? 0 : (at(condition, "evt") ?? "") === "" ? milliseconds(at(condition, "delay") || "0") : null;
  if ((at(timeNode, "presetClass") ?? "") !== "") {
    found.push([timeNode, wait, own]);
    return;
  }
  for (const child of el(timeNode, "childTnLst")?.children ?? []) {
    effectNodes(child, Math.min(MAX_MS, wait + (own ?? 0)), levels - 1, found);
  }
}

/**
 * When a build starts, relative to the one before it. PowerPoint names it; this
 * package writes only the time, counted from the build that has the click: from
 * the lead's end on is `after-prev`, before that `with-prev`.
 */
function readTrigger(nodeType: string, lead: Build | null, begin: number, own: number): [Animation["trigger"] | null, number] {
  if (nodeType !== "") return [TRIGGERS.get(nodeType) ?? null, own];
  if (lead === null) return ["on-click", begin];
  const since = begin - lead.begin;
  if (lead.duration !== null && since >= lead.duration) return ["after-prev", since - lead.duration];
  return since >= 0 ? ["with-prev", since] : [null, 0];
}

/**
 * What one effect node does and to what. `effect` is null when the deck has no
 * word for it: another class of effect, a repeating or reversing one, one that
 * runs letter by letter, or one whose parts are not exactly the parts of a fade,
 * a fly-in, a wipe or a zoom over one duration.
 */
function readEffect(timeNode: XmlNode): Effect {
  let plain =
    !el(timeNode, "iterate") &&
    ["", "1000"].includes(at(timeNode, "repeatCount") ?? "") &&
    (at(timeNode, "repeatDur") ?? "") === "" &&
    !isOn(at(timeNode, "autoRev"));
  let target: Target | null = null;
  const durations = new Set<number>();
  const filters: string[] = [];
  const moves = new Map<string, [string, string] | null>();
  let scales = 0;
  for (const behaviour of el(timeNode, "childTnLst")?.children ?? []) {
    const common = el(behaviour, "cBhvr");
    const attribute = el(el(common, "attrNameLst"), "attrName")?.text ?? "";
    const of = readTarget(common);
    target ??= of;
    plain = plain && of !== null && of.spid === target!.spid && of.paragraph === target!.paragraph;
    if (behaviour.name === "set") {
      plain = plain && attribute === "style.visibility" && at(el(el(behaviour, "to"), "strVal"), "val") === "visible";
      continue;
    }
    durations.add(milliseconds(at(el(common, "cTn"), "dur")) ?? 0);
    if (behaviour.name === "animEffect" && at(behaviour, "transition") === "in") {
      filters.push(at(behaviour, "filter") ?? "");
    } else if (behaviour.name === "anim" && attribute !== "" && !moves.has(attribute)) {
      moves.set(attribute, fromTo(behaviour));
    } else if (behaviour.name === "animScale" && isGrowth(behaviour)) {
      scales++;
    } else {
      plain = false;
    }
  }

  const entrance = at(timeNode, "presetClass") === "entr";
  const [only] = durations;
  const duration = durations.size === 1 && only! > 0 ? only! : null;
  const named = plain && entrance && duration !== null ? nameEffect(filters, moves, scales) : null;
  return {
    spid: target?.spid ?? null,
    paragraph: target?.paragraph ?? null,
    entrance,
    effect: named?.effect ?? null,
    direction: named?.direction ?? null,
    duration,
  };
}

function nameEffect(
  filters: string[],
  moves: Map<string, [string, string] | null>,
  scales: number,
): { effect: Animation["effect"]; direction?: Animation["direction"] } | null {
  const runs = (attribute: string, from: string, to: string): boolean => {
    const move = moves.get(attribute);
    return !!move && move[0] === from && move[1] === to;
  };
  if (filters.length === 1 && filters[0] === "fade") {
    if (scales === 0 && moves.size === 0) return { effect: "fade" };
    const grows =
      (scales === 1 && moves.size === 0) ||
      (scales === 0 && moves.size === 2 && runs("ppt_w", "0", "#ppt_w") && runs("ppt_h", "0", "#ppt_h"));
    return grows ? { effect: "zoom" } : null;
  }
  if (scales > 0) return null;
  if (filters.length > 0) {
    const direction = moves.size === 0 && filters.length === 1 ? WIPES.get(filters[0]!) : undefined;
    return direction ? { effect: "wipe", direction } : null;
  }

  // PowerPoint states both axes and holds one still. A move on both is a fly-in
  // from a corner, which the deck has no word for.
  const moving = [...moves].filter(([attribute]) => !runs(attribute, "#" + attribute, "#" + attribute));
  const [only] = moving;
  const direction = moving.length === 1 && only![1] ? FLIGHTS.get([only![0], ...only![1]].join(" ")) : undefined;
  return direction ? { effect: "fly-in", direction } : null;
}

/** The two values an `<p:anim>` runs between, when it has exactly a start and an end. */
function fromTo(anim: XmlNode): [string, string] | null {
  const values = new Map<string, string>();
  for (const tav of el(anim, "tavLst")?.children ?? []) {
    const val = el(tav, "val");
    // LibreOffice leaves out the time of the start.
    values.set(at(tav, "tm") || "0", at(el(val, "strVal") ?? el(val, "fltVal"), "val") ?? "");
  }
  const [from, to] = [values.get("0"), values.get("100000")];
  return values.size === 2 && from !== undefined && to !== undefined ? [from, to] : null;
}

/** Whether an `<p:animScale>` grows from nothing to full size. */
function isGrowth(scale: XmlNode): boolean {
  const from = el(scale, "from");
  const to = el(scale, "to");
  return (
    at(from, "x") === "0" &&
    at(from, "y") === "0" &&
    at(to, "x") === "100000" &&
    at(to, "y") === "100000" &&
    !el(scale, "by")
  );
}

/**
 * What a behaviour acts on: a whole shape or one of its paragraphs. Null for
 * anything else (a slide, a sound, a part of a chart, a run of characters).
 */
function readTarget(common: XmlNode | undefined): Target | null {
  const shape = el(el(common, "tgtEl"), "spTgt");
  const spid = at(shape, "spid") ?? "";
  if (!shape || spid === "") return null;
  if (shape.children.length === 0) return { spid, paragraph: null };
  const range = shape.children[0]!.name === "txEl" ? el(shape.children[0], "pRg") : undefined;
  const start = milliseconds(at(range, "st"));
  if (start === null || at(range, "end") !== at(range, "st")) return null;
  return { spid, paragraph: start };
}

/**
 * The slide's `<p:transition>` or `<p:timing>`. PowerPoint wraps one it wrote with
 * newer features in an alternative; the first branch that has it is the one
 * meant, and a later one is a substitute for older programs.
 */
function slidePart(slide: XmlNode, name: string): XmlNode | undefined {
  const direct = el(slide, name);
  if (direct) return direct;
  for (const alternate of els(slide, "AlternateContent")) {
    for (const branch of alternate.children) {
      const found = el(branch, name);
      if (found) return found;
    }
  }
  return undefined;
}

function isOn(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

function milliseconds(value: string | undefined): number | null {
  return value !== undefined && /^[0-9]{1,10}$/.test(value) && Number(value) <= MAX_MS ? Number(value) : null;
}
