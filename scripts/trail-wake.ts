#!/usr/bin/env node
/**
 * Wakes registered bots for new trail messages or item notices.
 * One file with no dependencies, for Node 24 or later; docs/wake.md is the
 * guide.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const HELP = `Usage:
  trail-wake.ts listen --url=<trail's address> [--openbot-dir=<folder>]
      Listen for new inbox entries with each registered bot's own key.
      Runs until stopped and picks up bots added or removed meanwhile.
  trail-wake.ts add --name=<name> --key-file=<file> --agent=<OpenBot agent id> --routine=<OpenBot routine id> [--items-only]
      Register an OpenBot routine for messages and item updates. Replaces
      the previous registration under that name.
  trail-wake.ts add --name=<name> --key-file=<file> -- <command> [argument...]
      Register a command for messages only. Give its full path.
      The ids of the messages are in its TRAIL_MESSAGE_IDS, with spaces between.
  trail-wake.ts remove --name=<name>
      Forget a bot.

--key-file     holds the bot's own trail key
--items-only   wake only for item updates if a webhook already handles messages
--openbot-dir  OpenBot's automation folder, with the files url and headers
               (default ~/.config/OpenBot/automation)`;

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;
/** trail sends a heartbeat every 15 seconds: a stream silent for three of them is dead. */
const SILENCE_MS = 45_000;
const START_TIMEOUT_MS = 10_000;
/** OpenBot refuses a payload over 4,000 characters. */
const IDS_NAMED = 20;

/** An error whose message is safe to log: it never quotes a key, a token or a header. */
class Failure extends Error {}
class UsageError extends Error {}

type Routine = { agent: string; routine: string; itemsOnly?: boolean };
type Registration = { keyFile: string } & (Routine | { command: string[] });

const folder = (variable: string, fallback: string) => {
  const set = process.env[variable];
  return set && isAbsolute(set) ? set : join(homedir(), fallback);
};
const botsDir = join(folder("XDG_CONFIG_HOME", ".config"), "trail-wake/bots");
const stateDir = join(folder("XDG_STATE_HOME", ".local/state"), "trail-wake");
const botFile = (name: string) => join(botsDir, `${name}.json`);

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

/** Starts the routine with a sample of ids. The routine reads the full inbox. */
async function startRoutine(
  { agent, routine, itemsOnly }: Routine,
  ids: string[],
  openbotDir: string,
) {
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
        payload: `Call trail list_inbox with includeItems true.${itemsOnly ? " Handle only item entries." : ""} Unread ids: ${named}${more > 0 ? ` and ${more} more` : ""}`,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    },
  );
  await res.body?.cancel();
  if (!res.ok) throw new Failure(`OpenBot answered HTTP ${res.status}`);
}

/** Runs the bot's command until it exits. What it prints may quote a message, so only its errors reach the log. */
async function runCommand([file = "", ...args]: string[], ids: string[]) {
  const child = spawn(file, args, {
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, TRAIL_MESSAGE_IDS: ids.join(" ") },
  });
  const [code, signal] = await once(child, "exit");
  if (code !== 0)
    throw new Failure(`its command ended with ${signal ?? `status ${code}`}`);
}

type ListenOptions = { url: string; openbotDir: string };

/** Wakes one bot until `removed` aborts. */
async function listenFor(
  name: string,
  bot: Registration,
  { url, openbotDir }: ListenOptions,
  removed: AbortSignal,
) {
  const includeItems = "routine" in bot;
  const includeMessages = !includeItems || !bot.itemsOnly;
  const query = includeItems
    ? `?includeItems=${bot.itemsOnly ? "only" : "true"}`
    : "";
  const endpoint = `${url}/api/v1/messages/stream${query}`;
  const wokenFile = join(stateDir, `${name}.json`);
  /** Persist ids so a reconnect or restart doesn't repeat a wake. */
  let woken = new Set<string>(JSON.parse(readIfThere(wokenFile) ?? "[]"));
  /** Includes ids in the current start until it succeeds. */
  const pending = new Set<string>();
  let waking = false;

  const wait = (ms: number) =>
    sleep(ms, undefined, { signal: removed }).catch(() => {});

  /** Each attempt covers all pending ids. Callers can leave retries running in the background. */
  async function wake() {
    if (waking) return;
    waking = true;
    for (let failures = 0; pending.size > 0 && !removed.aborted; ) {
      const ids = [...pending];
      try {
        if ("command" in bot) await runCommand(bot.command, ids);
        else await startRoutine(bot, ids, openbotDir);
        for (const id of ids) {
          woken.add(id);
          // before the save: one that fails must not wake the bot again
          pending.delete(id);
        }
        writeJson(wokenFile, [...woken]);
        log(`${name}: woken for ${ids.join(", ")}`);
        failures = 0;
      } catch (err) {
        const ms = waitAfter(failures++);
        log(
          `${name}: not woken: ${reasonOf(err)}: trying again in ${inSeconds(ms)}`,
        );
        await wait(ms);
      }
    }
    waking = false;
  }

  /** One connection, until it ends; `onAlive` runs at each heartbeat. */
  async function connect(onAlive: () => void) {
    const silent = new AbortController();
    const watchdog = setTimeout(
      () => silent.abort(new Failure("trail went silent")),
      SILENCE_MS,
    );
    try {
      const res = await fetch(endpoint, {
        headers: headersOf(
          `authorization: Bearer ${readSetting(bot.keyFile)}`,
          bot.keyFile,
        ),
        redirect: "error",
        signal: AbortSignal.any([silent.signal, removed]),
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
          const {
            messages,
            items = [],
          }: {
            messages: { id: string }[];
            items?: { id: string }[];
          } = JSON.parse(data);
          const unread = new Set<string>();
          if (includeMessages) {
            for (const message of messages) unread.add(message.id);
          }
          if (includeItems) {
            for (const item of items) unread.add(item.id);
          }
          woken = new Set([...woken].filter((id) => unread.has(id)));
          for (const id of pending) if (!unread.has(id)) pending.delete(id);
          for (const id of unread) if (!woken.has(id)) pending.add(id);
          writeJson(wokenFile, [...woken]);
          log(`${name}: listening, ${unread.size} unread`);
        } else if (
          (includeMessages && event === "message") ||
          (includeItems && event === "item")
        ) {
          const { id } = JSON.parse(data);
          if (!woken.has(id)) pending.add(id);
        }
        void wake();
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
    if (removed.aborted) return;
    const ms = waitAfter(failures);
    log(`${name}: ${reason}: connecting again in ${inSeconds(ms)}`);
    await wait(ms);
    if (removed.aborted) return;
  }
}

/** Listens for every registered bot, following the folder as bots are added, changed and removed. */
function listen(options: ListenOptions) {
  const listening = new Map<string, { text: string; end: AbortController }>();
  const follow = () => {
    const registered = new Map<string, string>();
    for (const file of readdirSync(botsDir)) {
      const text = file.endsWith(".json")
        ? readIfThere(join(botsDir, file))
        : undefined;
      if (text) registered.set(file.slice(0, -".json".length), text);
    }
    for (const [name, { text, end }] of listening) {
      if (registered.get(name) === text) continue;
      end.abort();
      listening.delete(name);
      log(`${name}: ${registered.has(name) ? "changed" : "removed"}`);
    }
    for (const [name, text] of registered) {
      if (listening.has(name)) continue;
      const end = new AbortController();
      listening.set(name, { text, end });
      void listenFor(name, JSON.parse(text), options, end.signal);
    }
  };
  mkdirSync(botsDir, { recursive: true });
  watch(botsDir, follow);
  log(`waking the bots registered in ${botsDir}`);
  follow();
}

const options = {
  url: { type: "string" },
  "key-file": { type: "string" },
  "openbot-dir": { type: "string" },
  name: { type: "string" },
  agent: { type: "string" },
  routine: { type: "string" },
  "items-only": { type: "boolean" },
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
  const required = (
    option: "url" | "name" | "key-file" | "agent" | "routine",
  ) => {
    const value = values[option];
    if (!value) throw new UsageError(`--${option} is required`);
    return value;
  };
  /** Safe in a file name and a URL path. */
  const id = (option: "name" | "agent" | "routine") => {
    const value = required(option);
    if (!/^[\w-]+$/.test(value))
      throw new UsageError(`--${option} takes letters, digits, - and _`);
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
  const itemsOnly = values["items-only"];
  if (itemsOnly && (command !== "add" || rest.length > 0))
    throw new UsageError(
      "--items-only requires add with --agent and --routine",
    );
  if (rest.length > 0 && command !== "add")
    throw new UsageError(`unexpected ${rest.join(" ")}`);
  switch (command) {
    case "listen":
      return listen({
        url: trailUrl(),
        openbotDir:
          values["openbot-dir"] ??
          join(homedir(), ".config/OpenBot/automation"),
      });
    case "add": {
      const file = botFile(id("name"));
      const keyFile = resolve(required("key-file"));
      const [program] = rest;
      if (program && (values.agent || values.routine))
        throw new UsageError("give --agent and --routine, or a command");
      // the listener has its own working folder and PATH
      if (program && !isAbsolute(program))
        throw new UsageError(`${program} is not a full path`);
      const wakes = program
        ? { command: rest }
        : { agent: id("agent"), routine: id("routine"), itemsOnly };
      readSetting(keyFile);
      writeJson(file, { keyFile, ...wakes });
      console.log(`registered in ${file}`);
      return;
    }
    case "remove":
      rmSync(botFile(id("name")), { force: true });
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
