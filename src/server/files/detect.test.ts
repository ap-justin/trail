import { expect, test } from "vitest";
import {
  gifClaiming,
  jpegClaiming,
  jpegOriented,
  PNG,
  pngClaiming,
  SVG,
  TEXT,
  webpClaiming,
} from "../test-images.js";
import { detect } from "./detect.js";

const text = (value: string) => new Uint8Array(Buffer.from(value));
const download = {
  type: "application/octet-stream",
  width: null,
  height: null,
};

test.each([
  ["PNG", pngClaiming(1200, 750), "image/png", 1200, 750],
  ["JPEG", jpegClaiming(640, 480), "image/jpeg", 640, 480],
  [
    "a phone's 50 megapixel JPEG",
    jpegClaiming(8160, 6144),
    "image/jpeg",
    8160,
    6144,
  ],
  ["GIF", gifClaiming(320, 200), "image/gif", 320, 200],
  [
    "a GIF whose first frame is larger than it says",
    gifClaiming(1, 1, [320, 200]),
    "image/gif",
    320,
    200,
  ],
  ["WebP", webpClaiming("VP8X", 900, 600), "image/webp", 900, 600],
  [
    "a phone's upright JPEG",
    jpegOriented(4032, 3024, 6),
    "image/jpeg",
    3024,
    4032,
  ],
  [
    "the same in the other byte order",
    jpegOriented(4032, 3024, 8, { little: true }),
    "image/jpeg",
    3024,
    4032,
  ],
  [
    "a JPEG turned half round",
    jpegOriented(400, 300, 3),
    "image/jpeg",
    400,
    300,
  ],
])("%s is shown, at its own size", (_, bytes, type, width, height) => {
  expect(detect(bytes)).toEqual({ type, width, height });
});

test.each([
  ["SVG", SVG],
  ["HTML", text("<!doctype html><script>alert(1)</script>")],
  ["PDF", text("%PDF-1.7\n")],
  ["HEIC", text("\0\0\0\x18ftypheic\0\0\0\0")],
  ["plain text", TEXT],
  ["a GIF cut off before its size", text("GIF89a")],
  ["a GIF cut off before its first frame", gifClaiming(9, 9).subarray(0, 24)],
  [
    "a GIF whose first frame opens to 144 million pixels",
    gifClaiming(1, 1, [12_000, 12_000]),
  ],
  [
    "a JPEG that hides its size from a reader that skips by length",
    Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0x00, 0, 19]),
      jpegClaiming(12_000, 12_000).subarray(2, 19),
      jpegClaiming(8, 8).subarray(2),
    ]),
  ],
  ["a PNG that gives no size", PNG],
  ["a PNG of no width", pngClaiming(0, 10)],
  ["a small PNG that opens to 256 million pixels", pngClaiming(16_000, 16_000)],
  ["nothing", new Uint8Array()],
])("%s only downloads", (_, bytes) => {
  expect(detect(bytes)).toEqual(download);
});
