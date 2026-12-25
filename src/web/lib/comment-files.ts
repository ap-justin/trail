import { ApiError } from "@/lib/api";
import type { CommentFileView } from "@/lib/api-types";

/** The server's limits (`COMMENT_FILES_MAX` and `FILE_MAX_BYTES` in src/server/db/schema.ts). */
export const FILES_MAX = 10;
export const FILE_MAX_BYTES = 10 * 1024 * 1024;
const UPLOADS_AT_ONCE = 2;

const KB = 1024;
const MB = KB * KB;

/** A file's size as a person reads it, in the MB the limit is counted in. */
export function sizeText(bytes: number): string {
  if (bytes < KB) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  if (bytes < MB) {
    const kb = Math.round(bytes / KB);
    // 1023.6 KB would round to a unit that ends at 1024
    if (kb < KB) return `${kb} KB`;
  }
  const tenths = (bytes / MB) * 10;
  // a file just over the limit must not read as the limit
  const shown = bytes > FILE_MAX_BYTES ? Math.ceil(tenths) : Math.round(tenths);
  return `${shown / 10} MB`;
}

/** A name in the part that may be cut and the extension that always shows. */
export function nameParts(name: string): { stem: string; extension: string } {
  const extension = /(?<=.)\.[^.\s]{1,16}$/u.exec(name)?.[0] ?? "";
  return { stem: name.slice(0, name.length - extension.length), extension };
}

export type AddedFile = { file: File; isFolder?: boolean };

/** A row of the tray, in the order added. Only the first four kinds count toward the ten. */
export type TrayRow = { id: string } & (
  | { kind: "queued" | "failed"; name: string; size: number; file: File }
  /** `sent` is 0 to 1; at 1 the server has yet to confirm */
  | {
      kind: "uploading";
      name: string;
      size: number;
      file: File;
      sent: number;
    }
  | {
      kind: "ready";
      name: string;
      size: number;
      file: File;
      uploaded: CommentFileView;
    }
  | { kind: "refused"; name: string; reason: string }
  /** every file past the ten, in one row */
  | { kind: "too_many"; names: string[] }
);

export type Upload = (
  file: File,
  options: { signal: AbortSignal; onProgress: (sent: number) => void },
) => Promise<CommentFileView>;

const isCounted = (row: TrayRow) =>
  row.kind !== "refused" && row.kind !== "too_many";
/** On its way to the server, or waiting for its turn. */
export const isMoving = (row: TrayRow) =>
  row.kind === "queued" || row.kind === "uploading";

const overLimit = (size: number) =>
  `Not added: ${sizeText(size)} is over the 10 MB limit`;
const EMPTY = "Not added: the file is empty";

/** What the too_many row says: "Not added, 10 files at most: a.png, b.png and 3 more". */
export function tooManyText(names: readonly string[]): string {
  const shown = names.length > 3 ? names.slice(0, 2) : names;
  const more = names.length - shown.length;
  const list =
    more > 0
      ? `${shown.join(", ")} and ${more} more`
      : shown.length > 1
        ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`
        : shown.join("");
  return `Not added, ${FILES_MAX} files at most: ${list}`;
}

/**
 * The files being added to one comment: checked as they are added, uploaded
 * two at a time, and kept until the comment is posted. For
 * `useSyncExternalStore`: `rows()` is the same array until something changes.
 */
export function createTray(upload: Upload) {
  let rows: readonly TrayRow[] = [];
  let lastId = 0;
  const running = new Map<string, AbortController>();
  const listeners = new Set<() => void>();

  const newId = () => `file-${++lastId}`;

  function set(next: readonly TrayRow[]) {
    rows = next;
    for (const listener of listeners) listener();
  }

  const replace = (id: string, change: (row: TrayRow) => TrayRow) =>
    set(rows.map((row) => (row.id === id ? change(row) : row)));

  function fill() {
    while (running.size < UPLOADS_AT_ONCE) {
      const next = rows.find((row) => row.kind === "queued");
      if (next?.kind !== "queued") return;
      void run(next);
    }
  }

  async function run({
    id,
    name,
    size,
    file,
  }: Extract<TrayRow, { kind: "queued" | "failed" }>) {
    const controller = new AbortController();
    running.set(id, controller);
    replace(id, () => ({ id, kind: "uploading", name, size, file, sent: 0 }));
    // an answer that arrives after the row was removed is dropped
    const isCurrent = () => running.get(id) === controller;
    try {
      const uploaded = await upload(file, {
        signal: controller.signal,
        onProgress: (sent) => {
          if (!isCurrent()) return;
          replace(id, (row) =>
            row.kind === "uploading" ? { ...row, sent } : row,
          );
        },
      });
      if (!isCurrent()) return;
      replace(id, () => ({ id, kind: "ready", name, size, file, uploaded }));
    } catch (error) {
      if (!isCurrent()) return;
      const reason = refusalOf(error, size);
      replace(id, () =>
        reason === null
          ? { id, kind: "failed", name, size, file }
          : { id, kind: "refused", name, reason },
      );
    } finally {
      if (isCurrent()) {
        running.delete(id);
        fill();
      }
    }
  }

  return {
    rows: () => rows,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    add(added: readonly AddedFile[]) {
      let room = FILES_MAX - rows.filter(isCounted).length;
      const next: TrayRow[] = [];
      const past: string[] = [];
      for (const { file, isFolder } of added) {
        const { name, size } = file;
        const refuse = (reason: string) =>
          next.push({ id: newId(), kind: "refused", name, reason });
        if (isFolder) refuse("Not added: folders can't be added");
        else if (size === 0) refuse(EMPTY);
        else if (size > FILE_MAX_BYTES) refuse(overLimit(size));
        else if (room === 0) past.push(name);
        else {
          room -= 1;
          next.push({ id: newId(), kind: "queued", name, size, file });
        }
      }
      const earlier = rows.find((row) => row.kind === "too_many");
      const kept = past.length > 0 ? rows.filter((r) => r !== earlier) : rows;
      if (past.length > 0) {
        next.push({
          id: earlier?.id ?? newId(),
          kind: "too_many",
          names: [
            ...(earlier?.kind === "too_many" ? earlier.names : []),
            ...past,
          ],
        });
      }
      if (next.length === 0) return;
      set([...kept, ...next]);
      fill();
    },

    /** Takes the row away, and stops its upload if one is running. */
    remove(id: string) {
      const controller = running.get(id);
      running.delete(id);
      controller?.abort();
      set(rows.filter((row) => row.id !== id));
      fill();
    },

    retry(id: string) {
      replace(id, (row) =>
        row.kind === "failed" ? { ...row, kind: "queued" } : row,
      );
      fill();
    },

    /** The server no longer has the uploads: each is there to retry or remove. */
    expire() {
      set(
        rows.map((row) => {
          if (row.kind !== "ready") return row;
          const { uploaded: _, ...rest } = row;
          return { ...rest, kind: "failed" };
        }),
      );
    },

    /** Empties the tray and stops what is running: once the comment is posted, or the page is left. */
    clear() {
      const controllers = [...running.values()];
      running.clear();
      for (const controller of controllers) controller.abort();
      if (rows.length > 0) set([]);
    },
  };
}

export type Tray = ReturnType<typeof createTray>;

/** Why the server won't take the file whatever is tried again, or null when a retry may work. */
function refusalOf(error: unknown, size: number): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 413) return overLimit(size);
  return error.code === "empty_file" ? EMPTY : null;
}

/** What the comment box needs to know of its tray. */
export function trayState(rows: readonly TrayRow[]) {
  return {
    /** any file on its way or uploaded: enough for a comment without text */
    hasFiles: rows.some((row) => isCounted(row) && row.kind !== "failed"),
    failed: rows.filter((row) => row.kind === "failed").length,
    uploading: rows.filter(isMoving).length,
    /** in the order added, to post */
    fileIds: rows.flatMap((row) =>
      row.kind === "ready" ? row.uploaded.id : [],
    ),
  };
}

/** What a screen reader hears of a change to the tray. */
export function trayNews(
  before: readonly TrayRow[],
  now: readonly TrayRow[],
): string[] {
  const was = new Map(before.map((row) => [row.id, row]));
  const added = now.filter((row) => !was.has(row.id) && isCounted(row)).length;
  return [
    ...(added > 0 ? [`${added} ${added === 1 ? "file" : "files"} added`] : []),
    ...now.flatMap((row) => {
      const old = was.get(row.id);
      if (row.kind === "too_many") {
        const same =
          old?.kind === "too_many" && old.names.length === row.names.length;
        return same ? [] : tooManyText(row.names);
      }
      if (old?.kind === row.kind) return [];
      if (row.kind === "refused") return `${row.name}. ${row.reason}`;
      if (row.kind === "ready") return `${row.name} uploaded`;
      if (row.kind === "failed") return `${row.name} failed to upload`;
      return [];
    }),
  ];
}

/** Whether leaving the page would lose a file the person added. */
export const hasUnposted = (rows: readonly TrayRow[]) => rows.some(isCounted);
