import type { FileType } from "../db/schema.js";
import { declaredDimensions, sniffImageType } from "../service/photos.js";

/**
 * How many leading bytes decide a file's type and size in pixels. A JPEG's
 * size follows its metadata, which a phone fills with a preview and a color
 * profile, so it can be far in.
 */
export const DETECT_BYTES = 256 * 1024;

/**
 * The most pixels a page shows. Each takes 4 bytes in every reader's browser,
 * however small the file is: this many is about 256 MB, and more than a
 * phone's largest usual photo has.
 */
const SHOWN_MAX_PIXELS = 64_000_000;

export type Detected = {
  type: FileType;
  width: number | null;
  height: number | null;
};

const DOWNLOAD: Detected = {
  type: "application/octet-stream",
  width: null,
  height: null,
};

const isGif = (bytes: Uint8Array) =>
  /^GIF8[79]a$/.test(Buffer.from(bytes.subarray(0, 6)).toString("latin1"));

/**
 * What a file is, by its leading bytes alone: an image of one of the four
 * kinds a page shows, with the width and height it is shown at, or a
 * download. An image whose header gives no size, or more pixels than a page
 * shows, is a download too.
 */
export function detect(head: Uint8Array): Detected {
  if (isGif(head)) {
    const size = gifDimensions(head);
    return size === null
      ? DOWNLOAD
      : shown("image/gif", size.width, size.height);
  }
  const type = sniffImageType(head);
  if (type === null) return DOWNLOAD;
  const size = declaredDimensions(head, type);
  if (size === null) return DOWNLOAD;
  return type === "image/jpeg" && isTurned(head)
    ? shown(type, size.height, size.width)
    : shown(type, size.width, size.height);
}

const shown = (type: FileType, width: number, height: number): Detected =>
  width > 0 && height > 0 && width * height <= SHOWN_MAX_PIXELS
    ? { type, width, height }
    : DOWNLOAD;

/**
 * The size a GIF is drawn at, or null when its first frame isn't in these
 * bytes: a browser enlarges the size in the header to hold that frame.
 */
function gifDimensions(
  gif: Uint8Array,
): { width: number; height: number } | null {
  const view = new DataView(gif.buffer, gif.byteOffset, gif.byteLength);
  if (gif.length < 13) return null;
  const flags = view.getUint8(10);
  // the color table, when there is one, is 2 to 256 colors of 3 bytes
  let at = 13 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  while (gif[at] === 0x21) {
    at += 2; // an extension: its kind, then blocks that each start with their length
    while (gif[at]) at += 1 + (gif[at] as number);
    at += 1;
  }
  if (gif[at] !== 0x2c || at + 9 > gif.length) return null;
  return {
    width: Math.max(
      view.getUint16(6, true),
      view.getUint16(at + 1, true) + view.getUint16(at + 5, true),
    ),
    height: Math.max(
      view.getUint16(8, true),
      view.getUint16(at + 3, true) + view.getUint16(at + 7, true),
    ),
  };
}

/**
 * Whether a JPEG's Exif orientation turns it a quarter, as a phone held
 * upright records it: a browser then shows its width as its height.
 */
function isTurned(jpeg: Uint8Array): boolean {
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  let at = 2;
  while (at + 4 <= view.byteLength && view.getUint8(at) === 0xff) {
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at += 1; // fill byte before a marker
      continue;
    }
    // metadata comes before the frame header and the scan
    if (marker < 0xe0 && marker !== 0xdb && marker !== 0xc4) return false;
    const length = view.getUint16(at + 2);
    if (marker === 0xe1) {
      const end = Math.min(at + 2 + length, view.byteLength);
      const orientation = exifOrientation(
        jpeg.subarray(Math.min(at + 4, end), end),
      );
      if (orientation !== null) return orientation >= 5 && orientation <= 8;
    }
    at += 2 + length;
  }
  return false;
}

/** The orientation (1 to 8) in an Exif segment's first directory, or null. */
function exifOrientation(segment: Uint8Array): number | null {
  const EXIF = "Exif\0\0";
  if (Buffer.from(segment.subarray(0, 6)).toString("latin1") !== EXIF) {
    return null;
  }
  const tiff = segment.subarray(EXIF.length);
  if (tiff.length < 8) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const little = view.getUint16(0) === 0x4949;
  const directory = view.getUint32(4, little);
  if (directory + 2 > tiff.length) return null;
  const entries = view.getUint16(directory, little);
  for (let i = 0; i < entries; i++) {
    const entry = directory + 2 + i * 12;
    if (entry + 12 > tiff.length) return null;
    if (view.getUint16(entry, little) === 0x0112) {
      return view.getUint16(entry + 8, little);
    }
  }
  return null;
}
