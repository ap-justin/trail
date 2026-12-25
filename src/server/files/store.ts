import type { FileStorage } from "../config.js";
import { StorageError } from "../service/errors.js";
import { signedHeaders } from "./sign.js";

/** How long the storage service may stay silent before a call to it is given up. */
export const STORAGE_SILENCE_MS = 30_000;

type Bytes = Uint8Array<ArrayBuffer>;
export type ByteStream = ReadableStream<Bytes>;

/**
 * Where files' bytes are kept. A name is built by the server from ids and
 * never handed out. Each call throws `StorageError` when the storage service
 * is down, silent for too long or refuses.
 */
export type FileStore = {
  /** Stores exactly `size` bytes of `body`; an error `body` ends with is rethrown as it is, and nothing is stored. */
  put(name: string, body: ByteStream, size: number): Promise<void>;
  /** The object's bytes, to read or cancel; null when there is none. `signal` aborts when their reader leaves, which closes them at any point. */
  get(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ body: ByteStream; size: number } | null>;
  /** Deletes the object; one that isn't there counts as deleted. */
  delete(name: string, signal?: AbortSignal): Promise<void>;
};

export type FileStoreOptions = Extract<FileStorage, { bucket: string }> & {
  fetch?: typeof fetch;
  silenceMs?: number;
};

const down = () =>
  new StorageError(
    "file storage isn't answering, so nothing was saved or read: try again in a minute",
    "storage_down",
  );

/** A failure in trail's own words, so its message is safe to log. */
class Told extends Error {}

/** What the log says of a failure: other errors' messages name the bucket's address, or a header with the key. */
function reasonOf(why: unknown): string {
  if (why instanceof Told) return why.message;
  const cause = why instanceof Error && why.cause ? why.cause : why;
  if (!(cause instanceof Error)) return "unknown";
  return "code" in cause && typeof cause.code === "string"
    ? cause.code
    : cause.name;
}

/** A timer that aborts `controller` once `ms` pass between `start` and `stop`. */
function silence(controller: AbortController, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => clearTimeout(timer);
  return {
    stop,
    start() {
      stop();
      timer = setTimeout(
        () => controller.abort(new Told(`no answer in ${ms} ms`)),
        ms,
      );
    },
  };
}

/** A file store in one private S3-compatible bucket, named in the hostname as Tigris requires. */
export function createFileStore({
  endpoint,
  bucket,
  accessKeyId,
  secretAccessKey,
  fetch: send = fetch,
  silenceMs = STORAGE_SILENCE_MS,
}: FileStoreOptions): FileStore {
  const { protocol, host } = new URL(endpoint);
  const credentials = { accessKeyId, secretAccessKey };

  function call(
    method: "PUT" | "GET" | "DELETE",
    name: string,
    init: RequestInit & { headers?: Record<string, string> },
  ) {
    const url = new URL(`${protocol}//${bucket}.${host}/${name}`);
    // host is signed, and fetch sends the same one from the URL
    const { host: _, ...headers } = signedHeaders({
      method,
      url,
      headers: init.headers,
      region: "auto",
      credentials,
      now: new Date(),
    });
    // a redirect would carry the signature to another address
    return send(url, { ...init, method, headers, redirect: "error" });
  }

  /** Logs why a call failed, without the address or the key, and gives the error to throw. */
  function failed(what: string, why: unknown) {
    console.error(`file storage: ${what} failed:`, reasonOf(why));
    return down();
  }

  /** The status and the code S3 gives in an error's XML, so the log says more than the status. */
  async function refusal(res: Response) {
    const text = await res.text().catch(() => "");
    return new Told(
      `${res.status} ${/<Code>(\w+)<\/Code>/.exec(text)?.[1] ?? ""}`.trim(),
    );
  }

  return {
    async put(name, body, size) {
      const controller = new AbortController();
      // counts only while the storage service is the one to act, never while the sender is
      const quiet = silence(controller, silenceMs);
      const reader = body.getReader();
      let bodyError: { error: unknown } | undefined;
      const watched: ByteStream = new ReadableStream(
        {
          async pull(out) {
            quiet.stop();
            try {
              const { done, value } = await reader.read();
              quiet.start();
              if (done) out.close();
              else out.enqueue(value);
            } catch (error) {
              bodyError = { error };
              throw error;
            }
          },
          cancel: (reason) => reader.cancel(reason),
        },
        { highWaterMark: 0 },
      );
      quiet.start();
      try {
        const res = await call("PUT", name, {
          body: watched,
          duplex: "half",
          signal: controller.signal,
          headers: {
            "content-length": String(size),
            // whatever it is, the bucket itself would only ever offer it as a download
            "content-type": "application/octet-stream",
          },
        });
        if (!res.ok) throw await refusal(res);
        await res.body?.cancel();
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        if (bodyError) throw bodyError.error;
        throw failed("put", error);
      } finally {
        quiet.stop();
      }
    },

    async get(name, signal) {
      const controller = new AbortController();
      const quiet = silence(controller, silenceMs);
      quiet.start();
      let res: Response;
      try {
        res = await call("GET", name, {
          signal: signal
            ? AbortSignal.any([signal, controller.signal])
            : controller.signal,
          // the size told to the reader is the object's own
          headers: { "accept-encoding": "identity" },
        });
        if (res.status === 404) {
          await res.body?.cancel();
          return null;
        }
        if (!res.ok || !res.body) throw await refusal(res);
      } catch (error) {
        // the reader left, which is no failure of storage's
        throw signal?.aborted ? down() : failed("get", error);
      } finally {
        quiet.stop();
      }
      const reader = (res.body as ByteStream).getReader();
      let left = false;
      const leave = (reason?: unknown) => {
        left = true;
        return reader.cancel(reason);
      };
      // a response whose reader has already gone is never read or cancelled by the server
      const onAbort = () => void leave().catch(() => {});
      if (signal?.aborted) {
        onAbort();
        throw down();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      return {
        size: Number(res.headers.get("content-length")),
        body: new ReadableStream(
          {
            async pull(out) {
              quiet.start();
              try {
                const { done, value } = await reader.read();
                // an error, not an end: the bytes so far are not the whole file
                if (left) throw down();
                if (done) out.close();
                else out.enqueue(value);
              } catch (error) {
                throw left ? down() : failed("get", error);
              } finally {
                quiet.stop();
              }
            },
            cancel: leave,
          },
          { highWaterMark: 0 },
        ),
      };
    },

    async delete(name, signal) {
      const timeout = AbortSignal.timeout(silenceMs);
      try {
        const res = await call("DELETE", name, {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!res.ok && res.status !== 404) throw await refusal(res);
        await res.body?.cancel();
      } catch (error) {
        throw failed("delete", error);
      }
    },
  };
}
