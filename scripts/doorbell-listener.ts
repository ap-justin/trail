#!/usr/bin/env node
/**
 * Starts OpenBot routines the moment trail messages arrive for their bots.
 * One file with no dependencies, for Node 24 or later; docs/doorbell.md is
 * the guide.
 */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const HELP = `Usage:
  doorbell-listener.ts listen --url=<trail's address> [--key-file=<file>] [--openbot-dir=<folder>]
      Listen on trail with the doorbell bot's key and start each registered
      bot's routine when a message arrives for it. Runs until stopped.
  doorbell-listener.ts add --bot=<trail bot id> --agent=<OpenBot agent id> --routine=<OpenBot routine id>
      Register the routine to start for a bot, replacing the one it had.
  doorbell-listener.ts remove --bot=<trail bot id>
      Forget a bot's routine.

--key-file     holds the doorbell bot's trail key (default ~/.config/trail-doorbell/key)
--openbot-dir  OpenBot's automation folder, with the files url and headers
               (default ~/.config/OpenBot/automation)`;

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;
/** trail sends a heartbeat every 15 seconds: a stream silent for three of them is dead. */
const SILENCE_MS = 45_000;
const START_TIMEOUT_MS = 10_000;
/** Most message ids one start names: OpenBot refuses a payload over 4,000 characters. */
const IDS_NAMED = 20;
/** Client errors that can pass (a stale token, a timeout, the agent being changed, too many requests); any other is a refusal. */
const TRY_AGAIN = new Set([401, 408, 409, 429]);

/** An error whose message is safe to log: it never quotes a key, a token or a header. */
class Failure extends Error {}
class UsageError extends Error {}

type BotRef = { id: string; name: string };
type Heard = { id: string; to: BotRef };
type Registration = { agent: string; routine: string };

const folder = (variable: string, fallback: string) => {
  const set = process.env[variable];
  return set && isAbsolute(set) ? set : join(homedir(), fallback);
};
const configDir = join(folder("XDG_CONFIG_HOME", ".config"), "trail-doorbell");
const startedFile = join(
  folder("XDG_STATE_HOME", ".local/state"),
  "trail-doorbell/started.json",
);
const botFile = (botId: string) => join(configDir, "bots", `${botId}.json`);

const log = (line: string) => console.error(line);

/** The file's text, or undefined when there is no such file. */
function readIfThere(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Writes the file whole or not at all, so a crash never leaves half of it. */
function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value)}\n`);
  renameSync(`${file}.tmp`, file);
}

function readSetting(file: string): string {
  const text = readIfThere(file)?.trim();
  if (!text) throw new Failure(`${file} is missing or empty`);
  return text;
}

/** Headers of "Name: value" lines. Headers' own error quotes the value, so it never gets out. */
function headersOf(lines: string, source: string): Headers {
  try {
    const headers = new Headers();
    for (const line of lines.split("\n")) {
      const colon = line.indexOf(":");
      if (colon > 0)
        headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    return headers;
  } catch {
    throw new Failure(`${source} doesn't hold a usable header`);
  }
}

/** Why it failed, in words that quote nothing of the request. */
function reasonOf(err: unknown): string {
  if (err instanceof Failure) return err.message;
  if (!(err instanceof Error)) return "unknown error";
  const { code, path } = (err.cause ?? err) as NodeJS.ErrnoException;
  // a DOMException's code is a bare number
  return [err.name, code, path].filter((s) => typeof s === "string").join(" ");
}

/** How long to wait after this many failures in a row, up to half of it left to chance. */
const waitAfter = (failures: number) =>
  Math.min(FIRST_WAIT_MS * 2 ** failures, LONGEST_WAIT_MS) *
  (0.5 + Math.random() / 2);
const inSeconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** The named events of an event stream; `onRead` runs at everything received, heartbeats included. */
async function* eventsOf(
  body: ReadableStream<Uint8Array>,
  onRead: (text: string) => void,
) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    const text = decoder.decode(chunk, { stream: true });
    onRead(text);
    buffer += text;
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const field = (name: string) =>
        block
          .split("\n")
          .filter((line) => line.startsWith(`${name}: `))
          .map((line) => line.slice(name.length + 2))
          .join("\n");
      const event = field("event");
      if (event) yield { event, data: field("data") };
    }
  }
}

type ListenOptions = { url: string; keyFile: string; openbotDir: string };

async function listen({ url, keyFile, openbotDir }: ListenOptions) {
  /** Ids of the messages a start went out for, so a reconnect or a restart doesn't repeat it. */
  let started = new Set<string>(JSON.parse(readIfThere(startedFile) ?? "[]"));
  /** By bot id, the messages a start is running or waiting to be tried again for. */
  const pending = new Map<string, Set<string>>();

  /** Starts the bot once for these messages. Throws when OpenBot can't take it now. */
  async function start(bot: BotRef, ids: string[]) {
    const name = JSON.stringify(bot.name);
    const registered = readIfThere(botFile(bot.id));
    if (registered === undefined) {
      log(`no routine registered for ${name} (${bot.id})`);
      return;
    }
    const { agent, routine }: Registration = JSON.parse(registered);
    const named = ids.slice(0, IDS_NAMED).join(", ");
    const more = ids.length - IDS_NAMED;
    const headersFile = join(openbotDir, "headers");
    const headers = headersOf(readSetting(headersFile), headersFile);
    headers.set("content-type", "application/json");
    const res = await fetch(
      `${readSetting(join(openbotDir, "url"))}/v1/agents/${agent}/routines/${routine}/run`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          payload: `Unread in your trail inbox: ${named}${more > 0 ? ` and ${more} more` : ""}`,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(START_TIMEOUT_MS),
      },
    );
    await res.body?.cancel();
    if (res.status >= 400 && res.status < 500 && !TRY_AGAIN.has(res.status)) {
      log(
        `OpenBot refused to start ${name} (${bot.id}): HTTP ${res.status}, so check its routine and its permission to be started by scripts`,
      );
      return;
    }
    if (!res.ok) throw new Failure(`HTTP ${res.status}`);
    for (const id of ids) {
      started.add(id);
      // before the save: one that fails must not start the bot again
      pending.get(bot.id)?.delete(id);
    }
    writeJson(startedFile, [...started]);
    log(`started ${name} for ${ids.join(", ")}`);
  }

  /** Starts the bot until none of its messages is pending, on its own waits. Never throws. */
  async function startPending(bot: BotRef, ids: Set<string>) {
    for (let failures = 0; ids.size > 0; ) {
      const batch = [...ids];
      try {
        await start(bot, batch);
        for (const id of batch) ids.delete(id);
        failures = 0;
      } catch (err) {
        const wait = waitAfter(failures++);
        log(
          `OpenBot didn't start ${JSON.stringify(bot.name)} (${bot.id}): ${reasonOf(err)}: trying again in ${inSeconds(wait)}`,
        );
        await sleep(wait);
      }
    }
    pending.delete(bot.id);
  }

  /** Starts each bot once for all of its messages here; a bot already being started gets them in its next start. */
  function startAll(messages: Heard[]) {
    const idle = new Map<BotRef, Set<string>>();
    for (const { id, to } of messages) {
      if (started.has(id)) continue;
      let ids = pending.get(to.id);
      if (!ids) {
        ids = new Set();
        pending.set(to.id, ids);
        idle.set(to, ids);
      }
      ids.add(id);
    }
    for (const [bot, ids] of idle) void startPending(bot, ids);
  }

  /** One connection, until it ends; `onAlive` runs at each heartbeat. */
  async function connect(onAlive: () => void) {
    const silent = new AbortController();
    const watchdog = setTimeout(
      () => silent.abort(new Failure("trail went silent")),
      SILENCE_MS,
    );
    try {
      const res = await fetch(`${url}/api/v1/messages/stream`, {
        headers: headersOf(
          `authorization: Bearer ${readSetting(keyFile)}`,
          keyFile,
        ),
        redirect: "error",
        signal: silent.signal,
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new Failure(`trail answered HTTP ${res.status}`);
      }
      const events = eventsOf(res.body, (text) => {
        watchdog.refresh();
        if (text.includes(": heartbeat")) onAlive();
      });
      for await (const { event, data } of events) {
        if (event === "unread") {
          const { messages }: { messages: Heard[] } = JSON.parse(data);
          // a message no longer listed is read: nothing brings it back
          const unread = new Set(messages.map((m) => m.id));
          started = new Set([...started].filter((id) => unread.has(id)));
          for (const ids of pending.values())
            for (const id of ids) if (!unread.has(id)) ids.delete(id);
          writeJson(startedFile, [...started]);
          log(`listening on ${url}, ${messages.length} unread`);
          startAll(messages);
        } else if (event === "message") {
          startAll([JSON.parse(data)]);
        }
      }
      throw new Failure("trail ended the stream");
    } finally {
      clearTimeout(watchdog);
    }
  }

  for (let failures = 0; ; failures++) {
    let reason = "";
    try {
      await connect(() => {
        failures = 0;
      });
    } catch (err) {
      reason =
        err instanceof Failure
          ? err.message
          : `connection to trail failed: ${reasonOf(err)}`;
    }
    const wait = waitAfter(failures);
    log(`${reason}: connecting again in ${inSeconds(wait)}`);
    await sleep(wait);
  }
}

const options = {
  url: { type: "string" },
  "key-file": { type: "string" },
  "openbot-dir": { type: "string" },
  bot: { type: "string" },
  agent: { type: "string" },
  routine: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

function parse() {
  try {
    return parseArgs({ options, allowPositionals: true });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

async function main() {
  const { values, positionals } = parse();
  if (values.help) {
    console.log(HELP);
    return;
  }
  const required = (name: "url" | "bot" | "agent" | "routine") => {
    const value = values[name];
    if (!value) throw new UsageError(`--${name} is required`);
    return value;
  };
  /** An id, safe in a file name and a URL path. */
  const id = (name: "bot" | "agent" | "routine") => {
    const value = required(name);
    if (!/^[\w-]+$/.test(value))
      throw new UsageError(`--${name} takes an id: letters, digits, - and _`);
    return value;
  };
  const trailUrl = () => {
    const value = required("url");
    if (!/^https?:\/\//i.test(value) || !URL.canParse(value))
      throw new UsageError(
        "--url takes trail's address, like https://trail.example",
      );
    return value.replace(/\/+$/, "");
  };
  const [command, ...rest] = positionals;
  if (rest.length > 0) throw new UsageError(`unexpected ${rest.join(" ")}`);
  switch (command) {
    case "listen":
      return listen({
        url: trailUrl(),
        keyFile: values["key-file"] ?? join(configDir, "key"),
        openbotDir:
          values["openbot-dir"] ??
          join(homedir(), ".config/OpenBot/automation"),
      });
    case "add": {
      const file = botFile(id("bot"));
      writeJson(file, { agent: id("agent"), routine: id("routine") });
      console.log(`registered in ${file}`);
      return;
    }
    case "remove":
      rmSync(botFile(id("bot")), { force: true });
      return;
    default:
      throw new UsageError(
        command ? `unknown command ${command}` : "a command is required",
      );
  }
}

try {
  await main();
} catch (err) {
  const usage = err instanceof UsageError;
  console.error(
    usage
      ? `${err.message}\nRun with --help for usage.`
      : `stopped: ${reasonOf(err)}`,
  );
  process.exitCode = usage ? 2 : 1;
}
