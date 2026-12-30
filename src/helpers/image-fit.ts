/**
 * How a picture sits in its box: the arithmetic the writer uses to place it and
 * the reader uses to recognise it again. One copy, because `cover` is only
 * recognisable by doing exactly what the writer did. Mirrors PHP `Helpers\ImageFit`.
 */

/**
 * How far a box may be from the picture's own proportions and still count as
 * having them, in EMU: a tenth of a point. Programs store whole EMU, or whole
 * hundredths of a millimetre, so a picture nobody stretched is rarely exact.
 */
const SAME_SHAPE_EMU = 1270;

export interface SrcRect {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** Pixel width and height from a PNG, GIF, JPEG, WebP or BMP header, or null. */
export function imageSize(bytes: Uint8Array): [number, number] | null {
  const n = bytes.length;
  const view = new DataView(bytes.buffer, bytes.byteOffset, n);
  const starts = (text: string, from = 0): boolean => {
    for (let i = 0; i < text.length; i++) if (bytes[from + i] !== text.charCodeAt(i)) return false;
    return true;
  };
  let size: [number, number] | null = null;
  if (n >= 24 && bytes[0] === 0x89 && starts("PNG", 1)) {
    size = [view.getUint32(16), view.getUint32(20)];
  } else if (n >= 10 && starts("GIF")) {
    size = [view.getUint16(6, true), view.getUint16(8, true)];
  } else if (n >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    size = jpegSize(bytes, view);
  } else if (n >= 30 && starts("RIFF") && starts("WEBP", 8)) {
    if (starts("VP8 ", 12)) {
      size = [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
    } else if (starts("VP8L", 12)) {
      const bits = view.getUint32(21, true);
      size = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    } else if (starts("VP8X", 12)) {
      const u24 = (at: number): number => view.getUint16(at, true) + bytes[at + 2]! * 65536;
      size = [u24(24) + 1, u24(27) + 1];
    }
  } else if (n >= 26 && starts("BM")) {
    // Signed: a negative height means the rows run top to bottom.
    size = [view.getUint32(18, true), Math.abs(view.getInt32(22, true))];
  }
  return size && size[0] > 0 && size[1] > 0 && size[0] < 0x80000000 && size[1] < 0x80000000 ? size : null;
}

function jpegSize(bytes: Uint8Array, view: DataView): [number, number] | null {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = bytes[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return [view.getUint16(i + 7), view.getUint16(i + 5)];
    }
    i += 2 + view.getUint16(i + 2);
  }
  return null;
}

/**
 * The centre crop that fills a box without stretching, as the insets of an
 * `<a:srcRect>` in thousandths of a percent.
 */
export function coverRect(boxW: number, boxH: number, imgW: number, imgH: number): SrcRect {
  const boxAspect = boxW / boxH;
  const imgAspect = imgW / imgH;
  if (imgAspect > boxAspect) {
    const inset = Math.round(((1 - boxAspect / imgAspect) / 2) * 100000);
    return { l: inset, t: 0, r: inset, b: 0 };
  }
  const inset = imgAspect < boxAspect ? Math.round(((1 - imgAspect / boxAspect) / 2) * 100000) : 0;
  return { l: 0, t: inset, r: 0, b: inset };
}

/**
 * Whether a box already has the picture's proportions. Then the picture is
 * neither stretched nor letterboxed in it, and `contain` leaves it alone.
 */
export function sameShape(boxW: number, boxH: number, imgW: number, imgH: number): boolean {
  return (
    Math.abs((imgH * boxW) / imgW - boxH) <= SAME_SHAPE_EMU || Math.abs((imgW * boxH) / imgH - boxW) <= SAME_SHAPE_EMU
  );
}
