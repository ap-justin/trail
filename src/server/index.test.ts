import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, expect, test, vi } from "vitest";
import { migrate, openDatabase } from "./db/client.js";

const dir = mkdtempSync(join(tmpdir(), "trail-index-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const entry = new URL("./index.ts", import.meta.url).pathname;

const valid = {
  TRAIL_OWNER_GITHUB: "boot-owner",
  BETTER_AUTH_SECRET: "boot-secret-that-is-at-least-32-characters",
};

/**
 * A POST to the booted server's port with exactly these headers: node's fetch
 * won't let a caller set Host.
 */
function post(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "POST", headers },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * The real entrypoint under a bare environment of exactly `env`, stopped once it listens or exits;
 * `whileListening` runs first, given the port, and the boot waits for it.
 */
function boot(
  env: Record<string, string>,
  name: string,
  whileListening?: (port: number) => Promise<void>,
) {
  const databasePath = join(dir, `${name}.db`);
  return new Promise<{
    status: number | null;
    output: string;
    listening: boolean;
    databasePath: string;
  }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", entry], {
      // no inherited TRAIL_* or BETTER_AUTH_*: the caller's shell must not satisfy the config
      env: {
        PATH: process.env.PATH,
        DATABASE_PATH: databasePath,
        PORT: "0",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let listening = false;
    let during: unknown;
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const port = /trail listening on :(\d+)/.exec(output)?.[1];
      if (!listening && port) {
        listening = true;
        void (whileListening?.(Number(port)) ?? Promise.resolve())
          .catch((error: unknown) => {
            during = error;
          })
          .finally(() => child.kill("SIGTERM"));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (status) => {
      if (during) reject(during);
      else resolve({ status, output, listening, databasePath });
    });
  });
}

test("the entrypoint boots and listens with both required variables", async () => {
  const run = await boot(valid, "valid");
  expect(run.listening).toBe(true);
}, 30_000);

test.each([
  ["TRAIL_OWNER_GITHUB", "missing", { TRAIL_OWNER_GITHUB: undefined }],
  ["TRAIL_OWNER_GITHUB", "empty", { TRAIL_OWNER_GITHUB: "" }],
  ["BETTER_AUTH_SECRET", "missing", { BETTER_AUTH_SECRET: undefined }],
  ["BETTER_AUTH_SECRET", "empty", { BETTER_AUTH_SECRET: "" }],
  [
    "BETTER_AUTH_SECRET",
    "31 characters",
    { BETTER_AUTH_SECRET: "x".repeat(31) },
  ],
] as const)(
  "the entrypoint exits non-zero naming %s when it is %s, before touching the database",
  async (variable, name, change) => {
    const env: Record<string, string> = { ...valid };
    for (const [key, value] of Object.entries(change)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const run = await boot(env, `${variable}-${name}`.replace(/\W/g, "_"));
    expect(run.listening).toBe(false);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(variable);
    expect(existsSync(run.databasePath)).toBe(false);
  },
  30_000,
);

/** The keys of the products in the database a boot left, A to Z. */
function productKeys(databasePath: string): string[] {
  const db = new Database(databasePath, { readonly: true });
  try {
    return (
      db.prepare("select key from product order by key").all() as {
        key: string;
      }[]
    ).map((r) => r.key);
  } finally {
    db.close();
  }
}

test("a boot reminds a bot of work that went quiet while the server was down", async () => {
  const db = openDatabase(join(dir, "quiet.db"));
  migrate(db);
  const eightDaysAgo = Date.now() - 8 * 86_400_000;
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 1, 1);
    insert into issue (id, product_id, number, type, title, status, assignee_id, created_by, created_at, updated_at)
      values ('i1', 'p1', 1, 'todo', 'forgotten', 'in_progress', 'alpha', 'alpha', 1, ${eightDaysAgo});
  `);
  db.$client.close();
  const run = await boot(valid, "quiet");
  const after = new Database(run.databasePath, { readonly: true });
  try {
    expect(
      after.prepare("select bot_id, issue_id, reason from item_inbox").all(),
    ).toEqual([{ bot_id: "alpha", issue_id: "i1", reason: "quiet" }]);
  } finally {
    after.close();
  }
}, 30_000);

test("a boot with file storage set says files are on and runs their cleanup", async () => {
  const db = openDatabase(join(dir, "files.db"));
  migrate(db);
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 1, 1);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at)
      values ('i1', 'p1', 1, 'todo', 'with a file', 'open', 'alpha', 1, 1);
    insert into file (id, issue_id, uploader_id, name, size, type, state, delete_at, created_at)
      values ('f1', 'i1', 'alpha', 'a.txt', 1, 'application/octet-stream', 'ready', 1, 1);
  `);
  db.$client.close();
  const seen: { me?: unknown } = {};
  await boot(
    {
      ...valid,
      // nothing leaves the machine: the bucket goes before the endpoint's host,
      // and `trail-files.127.0.0.1` is no URL, so each call fails unsent
      FILES_ENDPOINT: "http://127.0.0.1:9",
      FILES_BUCKET: "trail-files",
      FILES_ACCESS_KEY_ID: "made-up-key-id",
      FILES_SECRET_ACCESS_KEY: "made-up-secret",
    },
    "files",
    async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/web/me`);
      seen.me = await res.json();
      const left = new Database(join(dir, "files.db"), { readonly: true });
      try {
        // the cleanup takes a due file before it asks storage to delete it
        await vi.waitFor(
          () =>
            expect(left.prepare("select state from file").all()).toEqual([
              { state: "deleting" },
            ]),
          { timeout: 5000 },
        );
      } finally {
        left.close();
      }
    },
  );
  expect(seen.me).toMatchObject({ fileUploads: true });
}, 30_000);

test("a boot in preview mode seeds its empty database", async () => {
  const run = await boot(
    {
      ...valid,
      TRAIL_PREVIEW_MODE: "1",
    },
    "preview",
  );
  expect(run.listening).toBe(true);
  expect(productKeys(run.databasePath)).toEqual(["HBR", "LTN", "NGT"]);
  expect(run.output).toContain(
    "TRAIL_PREVIEW_MODE is on: a request with a loopback Host can sign in as the owner with no password; never set this on a real deploy",
  );
}, 30_000);

test("in preview mode the real server answers the sign-in route only for a loopback Host", async () => {
  const seen: Record<string, { status: number; body: string }> = {};
  const run = await boot(
    { ...valid, TRAIL_PREVIEW_MODE: "1" },
    "preview-hosts",
    async (port) => {
      const send = (host: string) =>
        post(port, "/api/preview/sign-in", {
          host,
          origin: `http://${host}`,
        });
      seen.other = await send("x.example.test");
      seen.loopback = await send(`localhost:${port}`);
    },
  );
  expect(run.listening).toBe(true);
  expect(seen.other?.status).toBe(404);
  expect(JSON.parse(seen.other?.body ?? "{}")).toEqual({
    error: { code: "not_found", message: "no route POST /api/preview/sign-in" },
  });
  expect(seen.loopback?.status).toBe(200);
  expect(JSON.parse(seen.loopback?.body ?? "{}")).toEqual({ redirectTo: "/" });
}, 30_000);

/** Whether something accepts a connection at this address and port. */
function answersAt(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

test("a boot in preview mode listens on 127.0.0.1 and no other address", async () => {
  const seen: Record<string, boolean> = {};
  await boot(
    { ...valid, TRAIL_PREVIEW_MODE: "1" },
    "preview-address",
    async (port) => {
      seen.ipv4 = await answersAt("127.0.0.1", port);
      seen.ipv6 = await answersAt("::1", port);
    },
  );
  expect(seen).toEqual({ ipv4: true, ipv6: false });
}, 30_000);

test("a boot takes the address to listen on from HOST", async () => {
  const seen: Record<string, boolean> = {};
  await boot({ ...valid, HOST: "127.0.0.1" }, "host", async (port) => {
    seen.ipv4 = await answersAt("127.0.0.1", port);
    seen.ipv6 = await answersAt("::1", port);
  });
  expect(seen).toEqual({ ipv4: true, ipv6: false });
}, 30_000);

test("a boot logs one line that a leftover TRAIL_PREVIEW_PASSWORD is ignored, and still starts", async () => {
  const run = await boot(
    {
      ...valid,
      TRAIL_PREVIEW_MODE: "1",
      TRAIL_PREVIEW_PASSWORD: "made-up-leftover-password",
    },
    "leftover-password",
  );
  expect(run.listening).toBe(true);
  const lines = run.output
    .split("\n")
    .filter((line) => line.includes("TRAIL_PREVIEW_PASSWORD"));
  expect(lines).toEqual([expect.stringMatching(/ignored/)]);
  expect(run.output).not.toContain("made-up-leftover-password");
}, 30_000);

test("a boot outside preview mode still warns that a set TRAIL_PREVIEW_PASSWORD is ignored", async () => {
  const run = await boot(
    { ...valid, TRAIL_PREVIEW_PASSWORD: "made-up-leftover-password" },
    "leftover-password-off",
  );
  expect(run.listening).toBe(true);
  expect(run.output).toContain("TRAIL_PREVIEW_PASSWORD is set but ignored");
  expect(run.output).not.toContain("TRAIL_PREVIEW_MODE is on");
  expect(run.output).not.toContain("made-up-leftover-password");
}, 30_000);

test("a boot without a leftover TRAIL_PREVIEW_PASSWORD doesn't mention it", async () => {
  const run = await boot(
    { ...valid, TRAIL_PREVIEW_PASSWORD: "" },
    "no-leftover",
  );
  expect(run.listening).toBe(true);
  expect(run.output).not.toContain("TRAIL_PREVIEW_PASSWORD");
}, 30_000);

test.each(["FLY_APP_NAME", "FLY_MACHINE_ID"])(
  "a boot in preview mode on Fly (%s set) exits non-zero, saying to unset TRAIL_PREVIEW_MODE, before touching the database",
  async (variable) => {
    const run = await boot(
      { ...valid, TRAIL_PREVIEW_MODE: "1", [variable]: "made-up-fly-value" },
      `preview-on-fly-${variable}`,
    );
    expect(run.listening).toBe(false);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("unset TRAIL_PREVIEW_MODE");
    expect(existsSync(run.databasePath)).toBe(false);
  },
  30_000,
);

test("a boot on Fly without preview mode starts", async () => {
  const run = await boot(
    {
      ...valid,
      FLY_APP_NAME: "made-up-app",
      FLY_MACHINE_ID: "made-up-machine",
    },
    "fly-not-preview",
  );
  expect(run.listening).toBe(true);
}, 30_000);

test("a boot outside preview mode seeds nothing", async () => {
  const run = await boot(valid, "not-preview");
  expect(run.listening).toBe(true);
  expect(productKeys(run.databasePath)).toEqual([]);
}, 30_000);
