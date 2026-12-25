import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNull,
  lte,
  ne,
  or,
  type SQL,
} from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type ApiKeyAction,
  COMMENT_FILES_MAX,
  FILE_MAX_BYTES,
  type FileType,
  file,
  issue,
} from "../db/schema.js";
import { DETECT_BYTES, detect } from "../files/detect.js";
import { cleanFileName } from "../files/name.js";
import type { ByteStream, FileStore } from "../files/store.js";
import {
  ConflictError,
  NotFoundError,
  PayloadTooLargeError,
  ServiceError,
  StorageError,
  ValidationError,
} from "./errors.js";
import type { ActingActor } from "./index.js";
import type { Tx } from "./tx.js";

/** How long a file may wait for its comment before it is deleted. */
export const UNPOSTED_FILE_MS = 24 * 60 * 60 * 1000;
/** The most files one uploader may have waiting for a comment, across all items. */
export const UNPOSTED_FILES_MAX = 50;
/** The longest a request may take to arrive: a slow phone sending 10 MB. */
export const UPLOAD_MAX_MS = 30 * 60 * 1000;
/** After this an upload that never finished, its server having stopped, is deleted; none runs this long. */
const UPLOAD_LOST_MS = 2 * UPLOAD_MAX_MS;
/** How long after a failed upload its bytes are deleted: storage may still be saving what it never answered for. */
const FAILED_UPLOAD_MS = 5 * 60 * 1000;
/** How long after a failed delete it is tried again. */
export const DELETE_RETRY_MS = 10 * 60 * 1000;
/** How long an upload may send nothing before it is given up. */
const SENDER_SILENCE_MS = 30_000;

const FILE_MAX_TEXT = `${FILE_MAX_BYTES} bytes (10 MB)`;

export const fileTooLarge = (size?: number) =>
  `the file is ${size === undefined ? "" : `${size} bytes, `}over the limit: a file holds at most ${FILE_MAX_TEXT}`;

type FileRow = typeof file.$inferSelect;

/** A file as a comment lists it. */
export type FileView = {
  id: string;
  name: string;
  size: number;
  type: FileType;
  width: number | null;
  height: number | null;
  url: string;
};

/** The path a file is served at, which checks the reader's access on every request. */
const fileUrl = (id: string) => `/api/files/${id}`;

export const toFileView = (row: FileRow): FileView => ({
  id: row.id,
  name: row.name,
  size: row.size,
  type: row.type,
  width: row.width,
  height: row.height,
  url: fileUrl(row.id),
});

/** What file storage calls a file's bytes. */
const objectName = (id: string) => `files/${id}`;

/** The files of these comments, by comment id, each comment's in the order posted; none for one without. */
export function filesOf(
  db: Db | Tx,
  comments: { id: string; fileCount: number }[],
): (commentId: string) => FileView[] {
  const ids = comments.filter((c) => c.fileCount > 0).map((c) => c.id);
  const rows =
    ids.length === 0
      ? []
      : db
          .select()
          .from(file)
          .where(inArray(file.commentId, ids))
          .orderBy(asc(file.position))
          .all();
  const byComment = new Map<string, FileView[]>();
  for (const row of rows) {
    const id = row.commentId as string;
    byComment.set(id, [...(byComment.get(id) ?? []), toFileView(row)]);
  }
  return (id) => byComment.get(id) ?? [];
}

/** The ids of files to post, as sent; throws for too many, or the same one twice. */
export function validFileIds(ids: readonly string[]): string[] {
  if (ids.length > COMMENT_FILES_MAX) {
    throw new ValidationError(
      `fileIds names ${ids.length} files, and a comment holds at most ${COMMENT_FILES_MAX}: post the rest on another comment`,
      "too_many_files",
    );
  }
  if (new Set(ids).size < ids.length) {
    throw new ValidationError("fileIds names a file twice: send each id once");
  }
  return [...ids];
}

/**
 * Puts these files on the comment in the order given, in the comment's own
 * transaction: all of them, or a throw that undoes the comment too. Each must
 * be the author's own, uploaded to this item and on no comment yet; which of
 * those fails isn't said, so an id tells nobody of another's file.
 */
export function postFiles(
  tx: Tx,
  {
    ids,
    ...on
  }: { ids: string[]; authorId: string; issueId: string; commentId: string },
): FileView[] {
  return ids.map((id, position) => {
    const posted = tx
      .update(file)
      .set({
        state: "posted",
        commentId: on.commentId,
        position,
        deleteAt: null,
      })
      .where(
        and(
          eq(file.id, id),
          eq(file.state, "ready"),
          eq(file.uploaderId, on.authorId),
          eq(file.issueId, on.issueId),
        ),
      )
      .returning()
      .get();
    if (!posted) {
      throw new ValidationError(
        `fileIds names ${id}, which can't be posted here: a file goes on one comment, by whoever uploaded it, on the item it was uploaded to, within 24 hours. Upload it again and send the new id`,
        "file_not_postable",
      );
    }
    return toFileView(posted);
  });
}

const cutShort = () =>
  new ValidationError(
    "the upload stopped before the whole file arrived, so nothing was saved: send it again",
    "upload_incomplete",
  );

const wrongLength = (size: number) =>
  new ValidationError(
    `the body isn't the ${size} bytes its Content-Length says, so nothing was saved: send the file with its own length`,
    "length_mismatch",
  );

/**
 * `body` with its first `DETECT_BYTES` read ahead, holding no more than those
 * and the rest of the chunk they end in: the stream ends with an error once the
 * bytes pass `size` or end short of it, and when the sender goes silent.
 */
async function readAhead(body: ByteStream, size: number, silenceMs: number) {
  const reader = body.getReader();
  let seen = 0;
  /** The next chunk, or null at the end. */
  async function next() {
    let timer: NodeJS.Timeout | undefined;
    try {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(cutShort()), silenceMs);
        }),
      ]);
      seen += value?.length ?? 0;
      if (seen > size || (done && seen < size)) throw wrongLength(size);
      return done ? null : value;
    } catch (error) {
      void reader.cancel(error).catch(() => {});
      throw error instanceof ServiceError ? error : cutShort();
    } finally {
      clearTimeout(timer);
    }
  }
  // copied, since a list of chunks costs far more than their bytes when they come one by one
  const head = new Uint8Array(Math.min(size, DETECT_BYTES));
  let rest: Uint8Array<ArrayBuffer> | null = null;
  let ended = false;
  while (!ended && seen < DETECT_BYTES) {
    const at = seen;
    const chunk = await next();
    if (chunk === null) {
      ended = true;
      break;
    }
    const fits = chunk.subarray(0, head.length - at);
    head.set(fits, at);
    if (fits.length < chunk.length) rest = chunk.subarray(fits.length);
  }
  let headSent = false;
  const whole: ByteStream = new ReadableStream(
    {
      async pull(out) {
        if (!headSent) {
          headSent = true;
          out.enqueue(head);
          return;
        }
        if (rest !== null) {
          out.enqueue(rest);
          rest = null;
          return;
        }
        const chunk = ended ? null : await next();
        if (chunk === null) out.close();
        else out.enqueue(chunk);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { head, whole };
}

// one answer for a file that never was, one the reader can't open and one not
// posted yet, so none of them tells which it is
const noFile = () =>
  new NotFoundError(
    "no file at this URL that you can open: read the item's comments again for the files they carry now",
  );

export function createFiles({
  db,
  store,
  now = Date.now,
  silenceMs = SENDER_SILENCE_MS,
  seenBy,
  resolveItem,
  requireAction,
}: {
  db: Db;
  /** null: files are off */
  store: FileStore | null;
  now?: () => number;
  silenceMs?: number;
  /** the rows of `issue` the actor reaches, as a condition */
  seenBy: (actor: ActingActor) => SQL | undefined;
  /** the item `ref` names among those the actor reaches, or a 404 */
  resolveItem: (ref: string, actor: ActingActor) => { id: string };
  requireAction: (
    actor: ActingActor,
    action: ApiKeyAction,
    doing: string,
    reach?: () => unknown,
  ) => void;
}) {
  function requireStore(): FileStore {
    if (store) return store;
    throw new StorageError(
      "file storage isn't set up on this trail, so files can't be added or opened: say it in the comment's text, or link to the file",
      "files_off",
    );
  }

  const inMs = (ms: number) => new Date(now() + ms);

  /** Records a file whose bytes are about to be stored, so no stored bytes are ever unknown here. */
  function reserve(values: typeof file.$inferInsert): FileRow {
    return db.transaction(
      (tx) => {
        const waiting = tx
          .select({ n: count() })
          .from(file)
          .where(
            and(
              eq(file.uploaderId, values.uploaderId),
              inArray(file.state, ["uploading", "ready"]),
              // true of both states, and what lets SQLite use file_uploader_unposted_idx
              isNull(file.commentId),
            ),
          )
          .get();
        if ((waiting?.n ?? 0) >= UNPOSTED_FILES_MAX) {
          throw new ConflictError(
            `you have ${UNPOSTED_FILES_MAX} files uploaded and on no comment, the most trail keeps: post some of them, or wait; each is deleted 24 hours after its upload`,
            "too_many_unposted_files",
          );
        }
        return tx.insert(file).values(values).returning().get();
      },
      { behavior: "immediate" },
    );
  }

  return {
    /** Whether files can be uploaded and opened at all. */
    filesOn: store !== null,

    /**
     * Stores `body` as a file waiting for a comment of the actor's on the item,
     * which they must be able to comment on. `size` is what the sender
     * declared: over the limit it is refused before a byte is read, and a body
     * of any other length is refused as it goes past, with nothing kept.
     */
    async uploadFile(
      actor: ActingActor,
      input: { item: string; name: string; size: number; body: ByteStream },
    ): Promise<FileView> {
      const { size } = input;
      requireAction(actor, "comments", "attach a file", () =>
        resolveItem(input.item, actor),
      );
      const item = resolveItem(input.item, actor);
      const storage = requireStore();
      if (size > FILE_MAX_BYTES) {
        throw new PayloadTooLargeError(fileTooLarge(size));
      }
      if (size === 0) {
        throw new ValidationError(
          "the file is empty: send its bytes as the request body",
          "empty_file",
        );
      }
      const { head, whole } = await readAhead(input.body, size, silenceMs);
      const { id } = reserve({
        issueId: item.id,
        uploaderId: actor.id,
        name: cleanFileName(input.name),
        size,
        ...detect(head),
        state: "uploading",
        deleteAt: inMs(UPLOAD_LOST_MS),
      });
      const uploading = and(eq(file.id, id), eq(file.state, "uploading"));
      try {
        await storage.put(objectName(id), whole, size);
      } catch (error) {
        db.update(file)
          .set({ state: "deleting", deleteAt: inMs(FAILED_UPLOAD_MS) })
          .where(uploading)
          .run();
        throw error;
      }
      const ready = db
        .update(file)
        .set({ state: "ready", deleteAt: inMs(UNPOSTED_FILE_MS) })
        .where(uploading)
        .returning()
        .get();
      if (!ready) throw cutShort();
      return toFileView(ready);
    },

    /**
     * The file and how to read its bytes, for an actor who reaches its item
     * now: a posted one, or one not posted yet to its uploader alone. Anything
     * else is the same 404. `read`'s signal aborts when whoever asked leaves.
     */
    openFile(
      actor: ActingActor,
      id: string,
    ): {
      file: FileView;
      read: (signal?: AbortSignal) => Promise<ByteStream>;
    } {
      const row = db
        .select({ file })
        .from(file)
        .innerJoin(issue, eq(issue.id, file.issueId))
        .where(
          and(
            eq(file.id, id),
            or(
              eq(file.state, "posted"),
              and(eq(file.state, "ready"), eq(file.uploaderId, actor.id)),
            ),
            seenBy(actor),
          ),
        )
        .get()?.file;
      if (!row) throw noFile();
      requireAction(actor, "read", "open a file");
      const storage = requireStore();
      return {
        file: toFileView(row),
        async read(signal) {
          const found = await storage.get(objectName(row.id), signal);
          if (found?.size === row.size) return found.body;
          await found?.body.cancel();
          console.error(
            `file ${row.id} should be ${row.size} bytes, and storage has ${found?.size ?? "none"}`,
          );
          throw noFile();
        },
      };
    },
  };
}

/** Takes the next file whose time has come out of everyone's reach; null when none is due. */
export function takeFileToDelete(db: Db, now: number): string | null {
  const due = and(ne(file.state, "posted"), lte(file.deleteAt, new Date(now)));
  return db.transaction(
    (tx) => {
      const next = tx
        .select({ id: file.id })
        .from(file)
        .where(due)
        .orderBy(asc(file.deleteAt))
        .limit(1)
        .get();
      if (!next) return null;
      // it stays on record until its bytes are gone, and is tried again if they aren't
      tx.update(file)
        .set({ state: "deleting", deleteAt: new Date(now + DELETE_RETRY_MS) })
        .where(eq(file.id, next.id))
        .run();
      return next.id;
    },
    { behavior: "immediate" },
  );
}

/** Deletes a taken file's bytes, then its record. */
export async function deleteFile(
  db: Db,
  store: FileStore,
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  await store.delete(objectName(id), signal);
  db.delete(file)
    .where(and(eq(file.id, id), eq(file.state, "deleting")))
    .run();
}
