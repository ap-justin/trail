import { expect, test } from "vitest";
import { imageBox } from "./comment-image-size";

test.each([
  ["a wide one alone", 1200, 750, true, 480, 300, null],
  ["a tall one alone", 1179, 2556, true, 148, 320, null],
  ["a wide one with others", 1200, 750, false, 269, 168, null],
  ["a tall one with others", 1179, 2556, false, 77, 168, null],
  ["one smaller than the limit", 200, 100, true, 200, 100, null],
  ["a scroll of a page", 1000, 9000, false, 76, 168, "top"],
  ["a banner", 9000, 1000, true, 480, 160, "center"],
] as const)(
  "%s takes the room drawn for it",
  (_, width, height, alone, shownWidth, shownHeight, crop) => {
    expect(imageBox({ width, height }, { alone })).toMatchObject({
      width: shownWidth,
      height: shownHeight,
      crop,
    });
  },
);

test("a tiny image keeps its size in a space large enough to press", () => {
  expect(imageBox({ width: 16, height: 16 }, { alone: true })).toEqual({
    width: 16,
    height: 16,
    crop: null,
    space: { width: 48, height: 48 },
  });
});
