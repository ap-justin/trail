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

const SCRIPT = join(import.meta.dirname, "../../scripts/trail-wake.ts");
const OPENBOT_TOKEN = "openbot-token-0123456789";

const { app, request, addBot, addProject } = setupTestApp();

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
  home = mkdtempSync(join(tmpdir(), "trail-wake-"));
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

type Bot = ReturnType<typeof addBot>;

/** Starts the listener and waits until it listens for each of these bots. */
async function listen(
  bots: Bot[],
  { url = urlOf(trail), nodeArgs = [] as string[] } = {},
) {
  const before = log.length;
  child = spawn(
    process.execPath,
    [...nodeArgs, SCRIPT, "listen", `--url=${url}`],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk) => {
      log += chunk;
    });
  await logged("waking the bots registered in", before);
  for (const bot of bots) await connected(bot, before);
}

const logged = (text: string, since = 0) =>
  vi.waitFor(() => expect(log.slice(since)).toContain(text), {
    timeout: 10_000,
  });
const connected = (bot: Bot, since = 0) =>
  logged(`${bot.actor.displayName}: listening`, since);

/** Waits for exactly these starts, and for the listener to have saved them: it logs each one after that. */
async function started(ids: string[][]) {
  await vi.waitFor(() => expect(starts.map((s) => s.ids)).toEqual(ids), {
    timeout: 10_000,
  });
  for (const batch of ids) await logged(`for ${batch.join(", ")}\n`);
}

const connections = () => log.match(/listening/g);

/** An asker, and a bot registered to wake by its routine. */
function cast() {
  const asker = addBot(`tw-asker${n}`);
  const bot = addBot(`tw-bot${n}`);
  register(bot);
  return { asker, bot };
}

function register(
  bot: Bot,
  wakes = ["--agent=agent-1", `--routine=routine-${bot.actor.id}`],
) {
  const keyFile = join(home, `${bot.actor.displayName}.key`);
  writeFileSync(keyFile, `${bot.key}\n`);
  const { status, stderr } = run(
    "add",
    `--name=${bot.actor.displayName}`,
    `--key-file=${keyFile}`,
    ...wakes,
  );
  expect([status, stderr]).toEqual([0, ""]);
}

async function sendMessage(from: Bot, to: Bot) {
  const res = await request("POST", "/api/v1/messages", {
    key: from.key,
    json: { to: to.actor.id, text: "a secret" },
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { message: { id: string }; wakes: boolean };
}

async function send(from: Bot, to: Bot) {
  return (await sendMessage(from, to)).message.id;
}

async function assign(bot: Bot) {
  const product = addProject().key;
  const created = await request("POST", "/api/v1/items", {
    json: { product, type: "todo", title: "Draft", assignee: bot.actor.id },
  });
  expect(created.status).toBe(201);
  return ((await created.json()) as { key: string }).key;
}

async function notice(bot: Bot, item: string) {
  const res = await request("GET", "/api/v1/messages?includeItems=true", {
    key: bot.key,
  });
  const { items } = (await res.json()) as {
    items: { id: string; kind: string; key?: string }[];
  };
  const row = items.find((r) => r.kind === "item" && r.key === item);
  if (!row) throw new Error(`no notification for ${item}`);
  return row.id;
}

async function comment(item: string, body: string) {
  const res = await request("POST", `/api/v1/items/${item}/comments`, {
    json: { body },
  });
  expect(res.status).toBe(201);
}

test("a comment wakes the assignee after the assignment is read, even after a reconnect", async () => {
  const { bot } = cast();
  const item = await assign(bot);
  const assignment = await notice(bot, item);
  await listen([bot]);
  await started([[assignment]]);
  const read = await request("POST", "/api/v1/messages/read", {
    key: bot.key,
    json: { noticeIds: [assignment] },
  });
  expect(read.status).toBe(200);
  await comment(item, "Check the draft");
  const first = await notice(bot, item);
  await started([[assignment], [first]]);
  const before = log.length;
  trail.closeAllConnections();
  await connected(bot, before);
  await comment(item, "Check the revision");
  await started([[assignment], [first], [await notice(bot, item)]]);
}, 30_000);

test("--items-only skips messages before and after connecting and reports no message wake to senders", async () => {
  const asker = addBot(`tw-asker${n}`);
  const bot = addBot(`tw-bot${n}`);
  register(bot, ["--agent=a", "--routine=r", "--items-only"]);
  await send(asker, bot);
  const item = await assign(bot);
  const assignment = await notice(bot, item);
  await listen([bot]);
  await started([[assignment]]);
  expect((await sendMessage(asker, bot)).wakes).toBe(false);
  await comment(item, "Check this");
  await started([[assignment], [await notice(bot, item)]]);
}, 30_000);

test("a message starts the bot's routine once, and neither the key nor the token is logged", async () => {
  const { asker, bot } = cast();
  await listen([bot]);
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
  expect(log).not.toContain(bot.key);
  expect(log).not.toContain(OPENBOT_TOKEN);
}, 30_000);

test("a dropped connection is reopened: what came meanwhile starts the bot, what already started it doesn't", async () => {
  const { asker, bot } = cast();
  await listen([bot]);
  const first = await send(asker, bot);
  await started([[first]]);

  const before = log.length;
  trail.closeAllConnections();
  const meanwhile = await send(asker, bot);
  await connected(bot, before);
  await started([[first], [meanwhile]]);
  const after = await send(asker, bot);
  await started([[first], [meanwhile], [after]]);
}, 30_000);

test("a restarted listener starts each bot once for all it missed, and not again for what it already started", async () => {
  const { asker, bot } = cast();
  await listen([bot]);
  const first = await send(asker, bot);
  await started([[first]]);
  await stop();

  const missed = [await send(asker, bot), await send(asker, bot)];
  await listen([bot]);
  await started([[first], missed]);
}, 30_000);

test("a long backlog starts the bot once, for all of it", async () => {
  const { asker, bot } = cast();
  const backlog: string[] = [];
  for (let i = 0; i < 22; i++) backlog.push(await send(asker, bot));
  await listen([bot]);
  await logged(`for ${backlog.join(", ")}\n`);
  // OpenBot refuses a payload over 4,000 characters, so a start names only the first ones
  expect(starts.map((s) => s.ids)).toEqual([backlog.slice(0, 20)]);

  const next = await send(asker, bot);
  await logged(`for ${next}\n`);
  expect(starts).toHaveLength(2);
}, 30_000);

test("bots added and removed while it listens are followed without a restart", async () => {
  const { asker, bot } = cast();
  await listen([bot]);
  const late = addBot(`tw-late${n}`);
  const early = await send(asker, late);
  register(late);
  await started([[early]]);

  expect(run("remove", `--name=${late.actor.displayName}`).status).toBe(0);
  await logged(`${late.actor.displayName}: removed`);
  const missed = await send(asker, late);
  const id = await send(asker, bot);
  await started([[early], [id]]);

  register(late);
  await started([[early], [id], [missed]]);
}, 30_000);

test("a bot registered again while it listens is woken in the new way", async () => {
  const { asker, bot } = cast();
  await listen([bot]);
  const before = log.length;
  register(bot, ["--agent=agent-2", "--routine=routine-2"]);
  await logged(`${bot.actor.displayName}: changed`);
  await connected(bot, before);
  const id = await send(asker, bot);
  await started([[id]]);
  expect(starts[0]?.path).toBe(
    "POST /v1/agents/agent-2/routines/routine-2/run",
  );
}, 30_000);

test("a bot with a command is woken by running it with the message ids, again when it fails", async () => {
  const asker = addBot(`tw-asker${n}`);
  const bot = addBot(`tw-bot${n}`);
  const runs = join(home, "runs");
  const command = `const fs = require("node:fs");
    const again = fs.existsSync(process.argv[1]);
    fs.appendFileSync(process.argv[1], process.env.TRAIL_MESSAGE_IDS + "\\n");
    process.exit(again ? 0 : 3);`;
  register(bot, ["--", process.execPath, "-e", command, runs]);
  await assign(bot);
  const ids = [await send(asker, bot), await send(asker, bot)];
  await listen([bot]);
  await logged(`${bot.actor.displayName}: woken for ${ids.join(", ")}\n`);
  expect(readFileSync(runs, "utf8")).toBe(`${ids.join(" ")}\n`.repeat(2));
  expect(log).toContain(
    `${bot.actor.displayName}: not woken: its command ended with status 3: trying again in `,
  );
  expect(starts).toEqual([]);
}, 30_000);

test.each([
  [503, "OpenBot answered HTTP 503"],
  [404, "OpenBot answered HTTP 404"],
  [403, "OpenBot answered HTTP 403"],
  [HANG_UP, "TypeError UND_ERR_SOCKET"],
])(
  "a start OpenBot fails with %i (0: a dropped socket) is tried again on the same connection, and the log says why",
  async (answer, reason) => {
    const { asker, bot } = cast();
    await listen([bot]);
    answers.push(answer);
    const id = await send(asker, bot);
    await started([[id]]);
    expect(log).toContain(
      `${bot.actor.displayName}: not woken: ${reason}: trying again in `,
    );
    expect(connections()).toHaveLength(1);
    expect(log).not.toContain(OPENBOT_TOKEN);
  },
  30_000,
);

/** Another bot registered to wake by its routine. */
function addNeighbour() {
  const neighbour = addBot(`tw-neighbour${n}`);
  register(neighbour);
  return neighbour;
}

test("a bot whose starts fail holds up no other bot, and starts once for all that came meanwhile", async () => {
  const { asker, bot } = cast();
  const neighbour = addNeighbour();
  await listen([bot, neighbour]);
  failing = bot.actor.id;
  const waiting = [await send(asker, bot)];
  await logged(`${bot.actor.displayName}: not woken`);
  waiting.push(await send(asker, bot));
  const prompt = await send(asker, neighbour);
  await started([[prompt]]);
  failing = undefined;
  await started([[prompt], waiting]);
  expect(connections()).toHaveLength(2);
}, 30_000);

test("a start still running holds up no other bot, a reconnect meanwhile doesn't repeat it, and what comes meanwhile starts the bot next", async () => {
  const { asker, bot } = cast();
  const neighbour = addNeighbour();
  await listen([bot, neighbour]);
  holding = bot.actor.id;
  const slow = await send(asker, bot);
  await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 10_000 });
  const prompt = await send(asker, neighbour);
  await started([[prompt]]);
  expect(connections()).toHaveLength(2);

  const before = log.length;
  trail.closeAllConnections();
  await connected(bot, before);
  await connected(neighbour, before);
  const meanwhile = await send(asker, bot);
  // sent last: once it has started its bot, the listener has had the one before too
  const last = await send(asker, neighbour);
  await started([[prompt], [last]]);
  // a repeated start would be held too, so it never shows in `starts`
  expect(held).toHaveLength(1);
  holding = undefined;
  held[0]?.();
  await started([[prompt], [last], [slow], [meanwhile]]);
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
    const { bot } = cast();
    await listen([bot], {
      url: urlOf(silentTrail),
      nodeArgs: [`--import=data:text/javascript,${encodeURIComponent(hurry)}`],
    });
    await logged("trail went silent: connecting again in ");
    await connected(bot, log.indexOf("trail went silent"));
  } finally {
    await stop();
    silentTrail.close();
    silentTrail.closeAllConnections();
  }
}, 30_000);

test("a message read before its start works is forgotten at the next connection", async () => {
  const { asker, bot } = cast();
  await listen([bot]);
  failing = bot.actor.id;
  const id = await send(asker, bot);
  await logged(`${bot.actor.displayName}: not woken`);
  const read = await request("POST", "/api/v1/messages/read", {
    key: bot.key,
    json: { messageIds: [id] },
  });
  expect(read.status).toBe(200);
  const before = log.length;
  trail.closeAllConnections();
  await connected(bot, before);
  failing = undefined;
  const next = await send(asker, bot);
  await started([[next]]);
}, 30_000);

test("add replaces what a bot was registered with and remove forgets it", () => {
  const { bot } = cast();
  const name = `--name=${bot.actor.displayName}`;
  const keyFile = join(home, "other.key");
  writeFileSync(keyFile, bot.key);
  const added = run("add", name, `--key-file=${keyFile}`, "--", "/bin/wake");
  expect(added.status).toBe(0);
  const file = join(
    home,
    `.config/trail-wake/bots/${bot.actor.displayName}.json`,
  );
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    keyFile,
    command: ["/bin/wake"],
  });
  for (let i = 0; i < 2; i++) expect(run("remove", name).status).toBe(0);
  expect(() => readFileSync(file)).toThrow("ENOENT");
});

test("add refuses a key file that isn't there", () => {
  const { status, stderr } = run(
    "add",
    "--name=b",
    "--key-file=/nowhere/key",
    "--agent=a",
    "--routine=r",
  );
  expect(status).toBe(1);
  expect(stderr).toContain("/nowhere/key is missing");
  const file = join(home, ".config/trail-wake/bots/b.json");
  expect(() => readFileSync(file)).toThrow("ENOENT");
});

test.each([
  [
    ["add", "--name=../escape", "--key-file=k", "--agent=a", "--routine=r"],
    "--name",
  ],
  [["add", "--name=b", "--agent=a", "--routine=r"], "--key-file"],
  [["add", "--name=b", "--key-file=k", "--agent=a"], "--routine"],
  [
    ["add", "--name=b", "--key-file=k", "--", "wake"],
    "wake is not a full path",
  ],
  [
    ["add", "--name=b", "--key-file=k", "--agent=a", "--", "/bin/wake"],
    "--agent",
  ],
  [["listen"], "--url"],
  [
    ["add", "--name=b", "--key-file=k", "--items-only", "--", "/bin/wake"],
    "--items-only",
  ],
  [["listen", "--url=trail.example"], "--url"],
  [["sing"], "sing"],
  [["add", "--bogus"], "--bogus"],
])("a wrong command line %j exits 2 and names what is wrong", (args, named) => {
  const { status, stderr, stdout } = run(...args);
  expect([status, stdout]).toEqual([2, ""]);
  expect(stderr).toContain(named);
});
