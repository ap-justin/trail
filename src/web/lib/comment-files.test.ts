import { expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import type { CommentFileView } from "@/lib/api-types";
import {
  createTray,
  nameParts,
  sizeText,
  tooManyText,
  trayNews,
  trayState,
  type Upload,
} from "./comment-files";

const MB = 1024 * 1024;
const fileOf = (name: string, size = 5) =>
  Object.defineProperty(new File(["x"], name), "size", { value: size });
const viewOf = (file: File) =>
  ({ id: `id-${file.name}`, name: file.name }) as CommentFileView;

/** A tray whose uploads end only when the test says so. */
function heldTray() {
  const uploads = new Map<
    string,
    {
      signal: AbortSignal;
      progress: (sent: number) => void;
      done: () => Promise<void>;
      fail: (error: unknown) => Promise<void>;
    }
  >();
  const upload: Upload = (file, { signal, onProgress }) =>
    new Promise((resolve, reject) => {
      const settled = async () => {
        await Promise.resolve();
        await Promise.resolve();
      };
      uploads.set(file.name, {
        signal,
        progress: onProgress,
        done: () => {
          resolve(viewOf(file));
          return settled();
        },
        fail: (error) => {
          reject(error);
          return settled();
        },
      });
    });
  const tray = createTray(upload);
  const kinds = () => tray.rows().map((row) => row.kind);
  const idOf = (name: string) =>
    tray.rows().find((row) => "name" in row && row.name === name)?.id as string;
  const add = (...files: File[]) => tray.add(files.map((file) => ({ file })));
  return { tray, uploads, kinds, idOf, add };
}

test.each([
  [0, "0 bytes"],
  [1, "1 byte"],
  [21 * 1024, "21 KB"],
  [MB - 1, "1 MB"],
  [2.44 * MB, "2.4 MB"],
  [10 * MB, "10 MB"],
  [10 * MB + 1, "10.1 MB"],
  [24.3 * MB, "24.3 MB"],
])("%d bytes read %s", (bytes, text) => {
  expect(sizeText(bytes)).toBe(text);
});

test("the extension is kept apart from what may be cut", () => {
  expect(nameParts("midnight.rollover.mov")).toEqual({
    stem: "midnight.rollover",
    extension: ".mov",
  });
  expect(nameParts(".env")).toEqual({ stem: ".env", extension: "" });
  expect(nameParts("Makefile")).toEqual({ stem: "Makefile", extension: "" });
});

test("files upload two at a time and post in the order added, not the order finished", async () => {
  const { tray, uploads, kinds, add } = heldTray();
  add(fileOf("a.png"), fileOf("b.png"), fileOf("c.png"));
  expect(kinds()).toEqual(["uploading", "uploading", "queued"]);
  await uploads.get("b.png")?.done();
  expect(kinds()).toEqual(["uploading", "ready", "uploading"]);
  expect(trayState(tray.rows())).toMatchObject({ uploading: 2 });
  await uploads.get("c.png")?.done();
  await uploads.get("a.png")?.done();
  expect(trayState(tray.rows()).fileIds).toEqual([
    "id-a.png",
    "id-b.png",
    "id-c.png",
  ]);
});

test("ten files upload, and one row names all the others", () => {
  const { tray, add } = heldTray();
  add(...Array.from({ length: 11 }, (_, i) => fileOf(`${i + 1}.png`)));
  add(fileOf("12.png"));
  const rows = tray.rows();
  expect(rows).toHaveLength(11);
  expect(rows.at(-1)).toMatchObject({
    kind: "too_many",
    names: ["11.png", "12.png"],
  });
  expect(tooManyText(["a.png", "b.png", "c.png", "d.png", "e.png"])).toBe(
    "Not added, 10 files at most: a.png, b.png and 3 more",
  );
});

test("a file over the limit, an empty one and a folder are refused unsent, and alone don't make a comment", () => {
  const upload = vi.fn<Upload>();
  const tray = createTray(upload);
  tray.add([
    { file: fileOf("big.mov", 24.3 * MB) },
    { file: fileOf("empty.txt", 0) },
    { file: fileOf("photos"), isFolder: true },
  ]);
  expect(tray.rows().map((row) => "reason" in row && row.reason)).toEqual([
    "Not added: 24.3 MB is over the 10 MB limit",
    "Not added: the file is empty",
    "Not added: folders can't be added",
  ]);
  expect(upload).not.toHaveBeenCalled();
  expect(trayState(tray.rows())).toEqual({
    hasFiles: false,
    failed: 0,
    uploading: 0,
    fileIds: [],
  });
});

test("a failed upload can be tried again, and keeps its place", async () => {
  const { tray, uploads, kinds, idOf, add } = heldTray();
  add(fileOf("a.png"), fileOf("b.png"));
  await uploads.get("a.png")?.fail(new ApiError(503, "storage_down", "down"));
  expect(kinds()).toEqual(["failed", "uploading"]);
  expect(trayState(tray.rows()).failed).toBe(1);
  tray.retry(idOf("a.png"));
  expect(kinds()).toEqual(["uploading", "uploading"]);
  await uploads.get("a.png")?.done();
  expect(trayState(tray.rows()).fileIds).toEqual(["id-a.png"]);
});

test("the server's own size refusal reads like the page's, with no retry", async () => {
  const { tray, uploads, add } = heldTray();
  add(fileOf("a.png", 10 * MB));
  await uploads
    .get("a.png")
    ?.fail(new ApiError(413, "payload_too_large", "too large"));
  expect(tray.rows()[0]).toMatchObject({ kind: "refused" });
});

test("removing a file stops its upload, starts the next, and a late answer changes nothing", async () => {
  const { tray, uploads, kinds, idOf, add } = heldTray();
  add(fileOf("a.png"), fileOf("b.png"), fileOf("c.png"));
  tray.remove(idOf("a.png"));
  expect(uploads.get("a.png")?.signal.aborted).toBe(true);
  expect(kinds()).toEqual(["uploading", "uploading"]);
  await uploads.get("a.png")?.done();
  expect(kinds()).toEqual(["uploading", "uploading"]);
  tray.clear();
  expect(uploads.get("b.png")?.signal.aborted).toBe(true);
  expect(tray.rows()).toEqual([]);
});

test("uploads the server has dropped are there to retry", async () => {
  const { tray, uploads, kinds, idOf, add } = heldTray();
  add(fileOf("a.png"), fileOf("b.png"));
  await uploads.get("a.png")?.done();
  tray.expire();
  expect(kinds()).toEqual(["failed", "uploading"]);
  tray.retry(idOf("a.png"));
  expect(kinds()).toEqual(["uploading", "uploading"]);
});

test("a screen reader hears what was added, refused, uploaded and failed, and no progress", async () => {
  const { tray, uploads, add } = heldTray();
  const heard: string[][] = [];
  let before = tray.rows();
  tray.subscribe(() => {
    const now = tray.rows();
    const news = trayNews(before, now);
    if (news.length > 0) heard.push(news);
    before = now;
  });
  add(fileOf("a.png"), fileOf("b.mov"), fileOf("empty.txt", 0));
  uploads.get("a.png")?.progress(0.5);
  expect(tray.rows()[0]).toMatchObject({ sent: 0.5 });
  await uploads.get("a.png")?.done();
  await uploads.get("b.mov")?.fail(new ApiError(0, "network", "offline"));
  expect(heard).toEqual([
    ["2 files added", "empty.txt. Not added: the file is empty"],
    ["a.png uploaded"],
    ["b.mov failed to upload"],
  ]);
});
