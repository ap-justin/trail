import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { setupTestApp } from "./test-app.js";

const SCRIPT = join(import.meta.dirname, "../../scripts/doorbell-listener.ts");
const OPENBOT_TOKEN = "openbot-token-0123456789";

const { app, request, addBot } = setupTestApp();

const listener = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
// serve() types an http2 server too, which only a createServer option yields
if (!(listener instanceof Server)) throw new Error("expected an HTTP/1 server");
const trail = listener;

type Start = { path: string; authorization: string | undefined; ids: string[] };
const starts: Start[] = [];
/** What OpenBot answers the next starts with, 202 once these are used up. */
const answers: number[] = [];
const openbot = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const status = answers.shift() ?? 202;
  if (status === 202)
    starts.push({
      path: `${req.method} ${req.url}`,
      authorization: req.headers.authorization,
      ids: JSON.parse(body).payload.match(/[0-9a-f-]{36}/g),
    });
  res.writeHead(status).end();
});
openbot.listen(0, "127.0.0.1");
await vi.waitFor(() =>
  expect([trail.listening, openbot.listening]).toEqual([true, true]),
);
const urlOf = (server: Server) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let home: string;
let env: NodeJS.ProcessEnv;
let child: ChildProcess | undefined;
let log = "";
let n = 0;

beforeEach(() => {
  n++;
  log = "";
  starts.length = 0;
  answers.length = 0;
  home = mkdtempSync(join(tmpdir(), "trail-doorbell-"));
  const automation = join(home, ".config/OpenBot/automation");
  mkdirSync(automation, { recursive: true });
  writeFileSync(join(automation, "url"), `${urlOf(openbot)}\n`);
  writeFileSync(
    join(automation, "headers"),
    `Authorization: Bearer ${OPENBOT_TOKEN}\n`,
  );
  env = { PATH: process.env.PATH, HOME: home };
});

async function stop() {
  const running = child;
  child = undefined;
  if (!running || running.exitCode !== null) return;
  const exited = new Promise((resolve) => running.once("exit", resolve));
  running.kill();
  await exited;
}

afterEach(async () => {
  await stop();
  rmSync(home, { recursive: true, force: true });
});

afterAll(() => {
  for (const server of [trail, openbot]) {
    server.close();
    server.closeAllConnections();
  }
});

const run = (...args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });

/** Starts the listener on the doorbell's key and waits until it has the unread list. */
async function listen(bell: { key: string }) {
  const keyFile = join(home, "key");
  writeFileSync(keyFile, `${bell.key}\n`);
  const before = log.length;
  child = spawn(
    process.execPath,
    [SCRIPT, "listen", `--url=${urlOf(trail)}`, `--key-file=${keyFile}`],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk) => {
      log += chunk;
    });
  await connected(before);
}

const connected = (since: number) =>
  vi.waitFor(() => expect(log.slice(since)).toContain("listening"), {
    timeout: 10_000,
  });

const started = (ids: string[][]) =>
  vi.waitFor(() => expect(starts.map((s) => s.ids)).toEqual(ids), {
    timeout: 10_000,
  });

/** An asker, a doorbell, and a bot that named it and has a routine registered. */
async function cast() {
  const asker = addBot(`dl-asker${n}`);
  const bell = addBot(`dl-bell${n}`);
  const bot = addBot(`dl-bot${n}`);
  await optIn(bot, bell);
  register(bot);
  return { asker, bell, bot };
}
type Bot = ReturnType<typeof addBot>;

const optIn = (bot: Bot, bell: Bot) =>
  request("PUT", "/api/v1/me/doorbell", {
    key: bot.key,
    json: { bot: bell.actor.id },
  });

function register(bot: Bot) {
  const { status, stderr } = run(
    "add",
    `--bot=${bot.actor.id}`,
    "--agent=agent-1",
    `--routine=routine-${bot.actor.id}`,
  );
  expect([status, stderr]).toEqual([0, ""]);
}

async function send(from: Bot, to: Bot) {
  const res = await request("POST", "/api/v1/messages", {
    key: from.key,
    json: { to: to.actor.id, text: "a secret" },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { message: { id: string } }).message.id;
}

test("a message starts the bot's routine once, and neither the key nor the token is logged", async () => {
  const { asker, bell, bot } = await cast();
  await listen(bell);
  const id = await send(asker, bot);
  await started([[id]]);
  expect(starts).toEqual([
    {
      path: `POST /v1/agents/agent-1/routines/routine-${bot.actor.id}/run`,
      authorization: `Bearer ${OPENBOT_TOKEN}`,
      ids: [id],
    },
  ]);
  expect(log).toContain(id);
  expect(log).not.toContain(bell.key);
  expect(log).not.toContain(OPENBOT_TOKEN);
}, 30_000);

test("a dropped connection is reopened: what came meanwhile starts the bot, what already started it doesn't", async () => {
  const { asker, bell, bot } = await cast();
  await listen(bell);
  const first = await send(asker, bot);
  await started([[first]]);

  const before = log.length;
  trail.closeAllConnections();
  const meanwhile = await send(asker, bot);
  await connected(before);
  await started([[first], [meanwhile]]);
  const after = await send(asker, bot);
  await started([[first], [meanwhile], [after]]);
}, 30_000);

test("a restarted listener starts each bot once for all it missed, and not again for what it already started", async () => {
  const { asker, bell, bot } = await cast();
  await listen(bell);
  const first = await send(asker, bot);
  await started([[first]]);
  await stop();

  const missed = [await send(asker, bot), await send(asker, bot)];
  await listen(bell);
  await started([[first], missed]);
}, 30_000);

test("a bot that named no doorbell, or has no routine registered, starts nothing", async () => {
  const { asker, bell, bot } = await cast();
  const silent = addBot(`dl-silent${n}`);
  register(silent);
  const unregistered = addBot(`dl-unregistered${n}`);
  await optIn(unregistered, bell);
  await listen(bell);
  const unheard = await send(asker, silent);
  await send(asker, unregistered);
  const id = await send(asker, bot);
  // the other two came first, so a start for either would be here by now
  await started([[id]]);
  expect(log).toContain(`no routine registered for "dl-unregistered${n}"`);
  expect(log).not.toContain(unheard);
}, 30_000);

test("a start OpenBot can't take now is tried again", async () => {
  const { asker, bell, bot } = await cast();
  await listen(bell);
  answers.push(503);
  const id = await send(asker, bot);
  await started([[id]]);
  expect(answers).toEqual([]);
}, 30_000);

test("a start OpenBot refuses is logged and leaves the other starts alone", async () => {
  const { asker, bell, bot } = await cast();
  await listen(bell);
  answers.push(404, 403);
  await send(asker, bot);
  await send(asker, bot);
  const id = await send(asker, bot);
  await started([[id]]);
  expect(log).toContain(`OpenBot refused to start "dl-bot${n}"`);
  expect(log).toContain("HTTP 404");
  expect(log).toContain("HTTP 403");
  expect(log.match(/listening/g)).toHaveLength(1);
}, 30_000);

test("add replaces a bot's routine and remove forgets it", async () => {
  const bot = addBot(`dl-cli${n}`);
  register(bot);
  const args = [`--bot=${bot.actor.id}`, "--agent=a2", "--routine=r2"];
  expect(run("add", ...args).status).toBe(0);
  const file = join(home, `.config/trail-doorbell/bots/${bot.actor.id}.json`);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    agent: "a2",
    routine: "r2",
  });
  for (let i = 0; i < 2; i++)
    expect(run("remove", `--bot=${bot.actor.id}`).status).toBe(0);
  expect(() => readFileSync(file)).toThrow("ENOENT");
});

test.each([
  [["add", "--bot=../escape", "--agent=a", "--routine=r"], "--bot"],
  [["add", "--bot=b", "--agent=a"], "--routine"],
  [["listen"], "--url"],
  [["sing"], "sing"],
  [["add", "--bogus"], "--bogus"],
])("a wrong command line %j exits 2 and names what is wrong", (args, named) => {
  const { status, stderr, stdout } = run(...args);
  expect([status, stdout]).toEqual([2, ""]);
  expect(stderr).toContain(named);
});
