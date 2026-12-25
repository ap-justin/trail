import { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { createAuth } from "./auth/auth.js";
import { resendTransport } from "./auth/mail.js";
import { loadConfig } from "./config.js";
import { migrate, openDatabase } from "./db/client.js";
import { createEventBus } from "./events/bus.js";
import { createFileStore } from "./files/store.js";
import { createFileWorker } from "./files/worker.js";
import { createPullRequests } from "./github/pull-requests.js";
import { deriveUnsubscribeKey } from "./issue-end-mail/unsubscribe.js";
import { createIssueEndMailWorker } from "./issue-end-mail/worker.js";
import { createParkedWorker } from "./parked/worker.js";
import { seedPreview } from "./preview/seed.js";
import { createQuietWorker } from "./quiet/worker.js";
import { UPLOAD_MAX_MS } from "./service/files.js";
import { createService } from "./service/index.js";
import { webhookSettings } from "./service/webhooks.js";
import { onShutdownSignal } from "./shutdown.js";
import { createSlackAutoLink } from "./slack/index.js";
import { LiveStreams } from "./web/events.js";
import { deriveSecretKey } from "./webhooks/secret.js";
import { createWebhookWorker } from "./webhooks/worker.js";

const config = loadConfig();
const db = openDatabase(config.DATABASE_PATH);
migrate(db);
if (config.preview) {
  seedPreview(db, { ownerLogin: config.TRAIL_OWNER_GITHUB });
}
if ("missing" in config.github) {
  console.warn(
    `GitHub sign-in is off until ${config.github.missing.join(" and ")} is set; bots are unaffected`,
  );
}
if ("missing" in config.email) {
  console.warn(
    `Email sign-in is off until ${config.email.missing.join(" and ")} is set; GitHub sign-in is unaffected`,
  );
}
if ("missing" in config.slack && config.slack.partial) {
  console.warn(
    `Slack auto-link is off until ${config.slack.missing.join(" and ")} is set`,
  );
}
if ("missing" in config.files && config.files.partial) {
  console.warn(
    `Files on comments are off until ${config.files.missing.join(" and ")} is set`,
  );
}
if (config.preview) {
  console.warn(
    "TRAIL_PREVIEW_MODE is on: a request with a loopback Host can sign in as the owner with no password; never set this on a real deploy",
  );
}
// config ignores it, but an older preview's environment may still set it
if (process.env.TRAIL_PREVIEW_PASSWORD) {
  console.warn("TRAIL_PREVIEW_PASSWORD is set but ignored: unset it");
}
// vite builds the SPA to dist/web, beside this module once bundled to dist/index.js;
// under tsx this is src/server/index.ts, and `./web` there is the API's source
const webDir = fileURLToPath(
  new URL(
    import.meta.url.endsWith(".ts") ? "../../dist/web" : "./web",
    import.meta.url,
  ),
);
const streams = new LiveStreams();
const bus = createEventBus();
const auth = createAuth({ db, config, bus });
// aborts at the start of a drain, so a test call to a slow receiver doesn't hold the shutdown
const draining = new AbortController();
const webhooks = webhookSettings(deriveSecretKey(config.BETTER_AUTH_SECRET), {
  publicUrl: config.BETTER_AUTH_URL,
  signal: draining.signal,
});
const webhookWorker = createWebhookWorker({ db, bus, settings: webhooks });
const pullRequests = createPullRequests({ db, token: config.GITHUB_TOKEN });
const unsubscribeKey = deriveUnsubscribeKey(config.BETTER_AUTH_SECRET);
const issueEndMail = createIssueEndMailWorker({
  db,
  bus,
  mail:
    "missing" in config.email
      ? config.email
      : {
          from: config.email.from,
          // set: config.email lists BETTER_AUTH_URL as missing without it
          publicUrl: config.BETTER_AUTH_URL as string,
          unsubscribeKey,
          transport: resendTransport(config.email.resendApiKey),
        },
});
// the app keeps its own service to itself; this one shares its database and bus
const service = createService({ db, bus, webhooks, pullRequests });
const parked = createParkedWorker({ service });
const quiet = createQuietWorker({ service });
const fileStore =
  "missing" in config.files ? undefined : createFileStore(config.files);
const fileCleanup = fileStore && createFileWorker({ db, store: fileStore });
const slack =
  "missing" in config.slack
    ? undefined
    : createSlackAutoLink({
        db,
        signingSecret: config.slack.signingSecret,
        userToken: config.slack.userToken,
        // set: config.slack lists BETTER_AUTH_URL as missing without it
        publicUrl: config.BETTER_AUTH_URL as string,
        products: config.slack.products,
        signal: draining.signal,
      });
const server = serve(
  {
    fetch: createApp({
      db,
      bus,
      auth,
      streams,
      webDir,
      webhooks,
      pullRequests,
      unsubscribeKey,
      slack,
      askPerson: config.TRAIL_ASK_PERSON,
      fileStore,
    }).fetch,
    port: config.PORT,
    hostname: config.HOST,
    // Node's own five minutes cut a slow phone sending 10 MB; the cleanup of lost uploads counts on there being a limit
    serverOptions: { requestTimeout: UPLOAD_MAX_MS },
  },
  (info) => {
    console.log(`trail listening on :${info.port}`);
    // after the first listen: a restart sends what the outbox still holds
    webhookWorker.start();
    issueEndMail.start();
    parked.start();
    fileCleanup?.start();
    quiet.start();
    pullRequests.start();
  },
);
// serve() types an http2 server too, which only a createServer option yields
if (!(server instanceof Server)) throw new Error("expected an HTTP/1 server");

onShutdownSignal({
  server,
  onDraining: () => {
    draining.abort();
    void streams.end();
  },
  // a stream the deadline cut can still be mid-query: the database closes after its last
  onClosed: async () => {
    quiet.stop();
    await streams.end();
    await Promise.all([
      webhookWorker.stop(),
      issueEndMail.stop(),
      parked.stop(),
      fileCleanup?.stop(),
      slack?.stop(),
    ]);
    await pullRequests.stop();
    db.$client.close();
  },
  // plus shutdown-sync-timeout, under shutdown-timeout in litestream.yml, or the drain is killed mid-way
  deadlineMs: 4_000,
});
