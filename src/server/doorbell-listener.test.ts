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
const HANG_UP = 0;
/** What OpenBot answers the next starts with (HANG_UP drops the socket), 202 once these are used up. */
const answers: number[] = [];
/** Id of a bot whose every start gets a 503. */
let failing: string | undefined;
/** Id of a bot whose starts go unanswered until a test calls their entry in `held`. */
let holding: string | undefined;
const held: (() => void)[] = [];
const openbot = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const isFor = (bot: string | undefined) =>
    bot !== undefined && req.url?.includes(`routine-${bot}/`);
  if (isFor(holding))
    await new Promise<void>((resolve) => {
      held.push(resolve);
    });
  const status = isFor(failing) ? 503 : (answers.shift() ?? 202);
  if (status === HANG_UP) {
    req.socket.destroy();
    return;
  }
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
  held.length = 0;
  failing = undefined;
  holding = undefined;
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
  spawnSync(process.execPath, [SCRIPT, ...args], {
    env,
    encoding: "utf8",
    timeout: 10_000,
  });

/** Starts the listener on the doorbell's key and waits until it has the unread list. */
async function listen(
  bell: { key: string },
  { url = urlOf(trail), nodeArgs = [] as string[] } = {},
) {
  const keyFile = join(home, "key");
  writeFileSync(keyFile, `${bell.key}\n`);
  const before = log.length;
  child = spawn(
    process.execPath,
    [...nodeArgs, SCRIPT, "listen", `--url=${url}`, `--key-file=${keyFile}`],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk) => {
      log += chunk;
    });
  await connected(before);
}

const logged = (text: string, since = 0) =>
  vi.waitFor(() => expect(log.slice(since)).toContain(text), {
    timeout: 10_000,
  });
const connected = (since: number) => logged("listening", since);

/** Waits for exactly these starts, and for the listener to have saved them: it logs each one after that. */
async function started(ids: string[][]) {
  await vi.waitFor(() => expect(starts.map((s) => s.ids)).toEqual(ids), {
    timeout: 10_000,
  });
  for (const batch of ids) await logged(`for ${batch.join(", ")}\n`);
}

const connections = () => log.match(/listening/g);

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

test("a long backlog starts the bot once, for all of it", async () => {
  const { asker, bell, bot } = await cast();
  const backlog: string[] = [];
  for (let i = 0; i < 22; i++) backlog.push(await send(asker, bot));
  await listen(bell);
  await logged(`for ${backlog.join(", ")}\n`);
  // OpenBot refuses a payload over 4,000 characters, so a start names only the first ones
  expect(starts.map((s) => s.ids)).toEqual([backlog.slice(0, 20)]);

  const next = await send(asker, bot);
  await logged(`for ${next}\n`);
  expect(starts).toHaveLength(2);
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
  await started([[id]]);
  // the other two came before a whole start, so a start for either would be here by now
  const next = await send(asker, bot);
  await started([[id], [next]]);
  expect(log).toContain(`no routine registered for "dl-unregistered${n}"`);
  expect(log).not.toContain(unheard);
}, 30_000);

test.each([
  [503, "HTTP 503"],
  [401, "HTTP 401"],
  [409, "HTTP 409"],
  [429, "HTTP 429"],
  [HANG_UP, "TypeError UND_ERR_SOCKET"],
])(
  "a start OpenBot fails with %i (0: a dropped socket) is tried again on the same connection, and the log names OpenBot and the bot",
  async (answer, reason) => {
    const { asker, bell, bot } = await cast();
    await listen(bell);
    answers.push(answer);
    const id = await send(asker, bot);
    await started([[id]]);
    expect(log).toContain(
      `OpenBot didn't start "dl-bot${n}" (${bot.actor.id}): ${reason}: trying again in `,
    );
    expect(connections()).toHaveLength(1);
    expect(log).not.toContain(OPENBOT_TOKEN);
  },
  30_000,
);

/** Another bot that named the doorbell and has a routine registered. */
async function addNeighbour(bell: Bot) {
  const neighbour = addBot(`dl-neighbour${n}`);
  await optIn(neighbour, bell);
  register(neighbour);
  return neighbour;
}

test("a bot whose starts fail holds up no other bot, and starts once for all that came meanwhile", async () => {
  const { asker, bell, bot } = await cast();
  const neighbour = await addNeighbour(bell);
  await listen(bell);
  failing = bot.actor.id;
  const waiting = [await send(asker, bot)];
  await logged(`OpenBot didn't start "dl-bot${n}"`);
  waiting.push(await send(asker, bot));
  // sent last, so once it has started its bot the listener has heard the one before
  const prompt = await send(asker, neighbour);
  await started([[prompt]]);
  failing = undefined;
  await started([[prompt], waiting]);
  expect(connections()).toHaveLength(1);
}, 30_000);

test("a start still running holds up no other bot, and a reconnect meanwhile doesn't repeat it", async () => {
  const { asker, bell, bot } = await cast();
  const neighbour = await addNeighbour(bell);
  await listen(bell);
  holding = bot.actor.id;
  const slow = await send(asker, bot);
  await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 10_000 });
  const prompt = await send(asker, neighbour);
  await started([[prompt]]);
  expect(connections()).toHaveLength(1);

  const before = log.length;
  trail.closeAllConnections();
  await connected(before);
  holding = undefined;
  held[0]?.();
  await started([[prompt], [slow]]);
  const next = await send(asker, bot);
  await started([[prompt], [slow], [next]]);
}, 30_000);

test("a connection gone silent is dropped and opened again", async () => {
  const silentTrail = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: unread\ndata: {"messages":[]}\n\n');
  });
  silentTrail.listen(0, "127.0.0.1");
  await vi.waitFor(() => expect(silentTrail.listening).toBe(true));
  // the listener's 45 s of silence pass in one
  const hurry = `const wait = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...args) => wait(run, ms === 45_000 ? 1_000 : ms, ...args);`;
  try {
    await listen(addBot(`dl-bell${n}`), {
      url: urlOf(silentTrail),
      nodeArgs: [`--import=data:text/javascript,${encodeURIComponent(hurry)}`],
    });
    await logged("trail went silent: connecting again in ");
    await connected(log.indexOf("trail went silent"));
  } finally {
    await stop();
    silentTrail.close();
    silentTrail.closeAllConnections();
  }
}, 30_000);

test("a start OpenBot refuses is logged and leaves the other starts alone", async () => {
  const { asker, bell, bot } = await cast();
  await listen(bell);
  for (const refusal of [404, 403]) {
    answers.push(refusal);
    await send(asker, bot);
    await logged(`HTTP ${refusal}, so check its routine`);
  }
  const id = await send(asker, bot);
  await started([[id]]);
  expect(log).toContain(`OpenBot refused to start "dl-bot${n}"`);
  expect(connections()).toHaveLength(1);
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
  [["listen", "--url=trail.example"], "--url"],
  [["sing"], "sing"],
  [["add", "--bogus"], "--bogus"],
])("a wrong command line %j exits 2 and names what is wrong", (args, named) => {
  const { status, stderr, stdout } = run(...args);
  expect([status, stdout]).toEqual([2, ""]);
  expect(stderr).toContain(named);
});
