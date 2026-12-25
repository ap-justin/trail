const ALONE = { width: 480, height: 320 };
const TOGETHER = { width: Number.POSITIVE_INFINITY, height: 168 };
/** The narrowest and widest shape shown; beyond it an image is cropped. */
const NARROWEST = 9 / 20;
const WIDEST = 3;
/** The least space an image takes, so a tiny one can still be pressed. */
const SMALLEST = 48;

export type ImageBox = {
  /** the image as drawn, in CSS pixels; `object-fit: cover` crops what the shape leaves out */
  width: number;
  height: number;
  /** a narrow image keeps its top, a wide one its middle */
  crop: "top" | "center" | null;
  /** the space it is centered in, at least 48 by 48 */
  space: { width: number; height: number };
};

/**
 * How large an image in a comment is drawn, known before it loads: whole
 * within 480×320 when it is the comment's only file, else 168 high. Never
 * larger than the image itself.
 */
export function imageBox(
  image: { width: number; height: number },
  { alone }: { alone: boolean },
): ImageBox {
  const shape = image.width / image.height;
  const crop = shape < NARROWEST ? "top" : shape > WIDEST ? "center" : null;
  const shown = {
    width: crop === "center" ? image.height * WIDEST : image.width,
    height: crop === "top" ? image.width / NARROWEST : image.height,
  };
  const most = alone ? ALONE : TOGETHER;
  const scale = Math.min(
    1,
    most.width / shown.width,
    most.height / shown.height,
  );
  const width = Math.max(1, Math.round(shown.width * scale));
  const height = Math.max(1, Math.round(shown.height * scale));
  return {
    width,
    height,
    crop,
    space: {
      width: Math.max(SMALLEST, width),
      height: Math.max(SMALLEST, height),
    },
  };
}
