import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { CommentFileView } from "@/lib/api-types";
import { commentFile } from "@/test/fixtures";
import { CommentFiles } from "./comment-files";

const show = (...files: CommentFileView[]) =>
  render(<CommentFiles files={files} onOpen={() => {}} />);
const roomOf = (name: string) => {
  const { width, aspectRatio } = screen.getByRole("button", { name }).style;
  return { width, aspectRatio };
};

const realMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = realMatchMedia;
});

test("an image alone is larger than the same image beside another file, and its room is there before it loads", () => {
  const { unmount } = show(commentFile("after.png"));
  expect(roomOf("after.png")).toEqual({
    width: "480px",
    aspectRatio: "480 / 300",
  });
  fireEvent.load(screen.getByRole("img", { name: "after.png" }));
  expect(roomOf("after.png")).toEqual({
    width: "480px",
    aspectRatio: "480 / 300",
  });
  unmount();
  show(commentFile("after.png"), commentFile("states.pdf"));
  expect(roomOf("after.png")).toEqual({
    width: "269px",
    aspectRatio: "269 / 168",
  });
});

test("a file the server didn't read as an image only downloads, whatever its name says", () => {
  show(
    commentFile("page.html"),
    commentFile("drawing.svg"),
    commentFile("fake.png", {
      type: "application/octet-stream",
      width: null,
      height: null,
    }),
  );
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  const links = screen.getAllByRole("link");
  expect(links.map((link) => link.getAttribute("download"))).toEqual([
    "page.html",
    "drawing.svg",
    "fake.png",
  ]);
  expect(
    screen.getByRole("link", { name: "Download fake.png, 21 KB" }),
  ).toHaveAttribute("href", "/api/files/f-fake.png");
});

test("an image that doesn't load turns into a row that downloads it", () => {
  show(commentFile("gone.png"), commentFile("kept.png"));
  fireEvent.error(screen.getByRole("img", { name: "gone.png" }));
  expect(
    screen.queryByRole("button", { name: "gone.png" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Download gone.png, 21 KB" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "kept.png" })).toBeInTheDocument();
});

test("a GIF shows only its first frame to a person who asked for less motion", () => {
  window.matchMedia = (query) =>
    ({
      ...realMatchMedia(query),
      matches: query.includes("reduced-motion"),
    }) as MediaQueryList;
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as null);
  show(commentFile("loop.gif", { type: "image/gif" }));
  const playing = screen.getByRole("img", { name: "loop.gif" });
  expect(playing).toHaveClass("opacity-0");
  fireEvent.load(playing);
  expect(drawImage).toHaveBeenCalledWith(playing, 0, 0);
});
