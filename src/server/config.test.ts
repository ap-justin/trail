import { expect, test } from "vitest";
import { loadConfig, loadDatabaseConfig } from "./config.js";

const required = {
  TRAIL_OWNER_GITHUB: "Octo-Cat",
  BETTER_AUTH_SECRET: "s".repeat(32),
};

test.each(Object.keys(required))(
  "the server refuses to start without %s",
  (name) => {
    const env: NodeJS.ProcessEnv = { ...required };
    delete env[name];
    expect(() => loadConfig(env)).toThrow(name);
  },
);

test("the owner's GitHub username is held lowercased", () => {
  expect(loadConfig(required).TRAIL_OWNER_GITHUB).toBe("octo-cat");
});

test.each([
  "@octo-cat",
  " octo-cat",
  "octo--cat",
  "-octo",
  "octo_cat",
  "a".repeat(40),
])("TRAIL_OWNER_GITHUB must be a GitHub username: %j is refused", (value) => {
  expect(() => loadConfig({ ...required, TRAIL_OWNER_GITHUB: value })).toThrow(
    "TRAIL_OWNER_GITHUB",
  );
});

const github = {
  GITHUB_CLIENT_ID: "id",
  GITHUB_CLIENT_SECRET: "secret",
  BETTER_AUTH_URL: "https://trail.example",
};

test("GitHub sign-in is on only with its credentials and BETTER_AUTH_URL", () => {
  expect(loadConfig({ ...required, ...github }).github).toEqual({
    clientId: "id",
    clientSecret: "secret",
  });
  expect(
    loadConfig({ ...required, ...github, BETTER_AUTH_URL: undefined }).github,
  ).toEqual({ missing: ["BETTER_AUTH_URL"] });
  expect(
    loadConfig({ ...required, ...github, GITHUB_CLIENT_SECRET: "" }).github,
  ).toEqual({ missing: ["GITHUB_CLIENT_SECRET"] });
  expect(loadConfig(required).github).toEqual({
    missing: ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "BETTER_AUTH_URL"],
  });
});

const email = {
  EMAIL_FROM: "trail <trail@mail.example>",
  RESEND_API_KEY: "re_test",
  BETTER_AUTH_URL: "https://trail.example",
};

test("email sign-in is on only with a sender, a Resend key and BETTER_AUTH_URL", () => {
  expect(loadConfig({ ...required, ...email }).email).toEqual({
    from: "trail <trail@mail.example>",
    resendApiKey: "re_test",
  });
  expect(
    loadConfig({ ...required, ...email, RESEND_API_KEY: "" }).email,
  ).toEqual({ missing: ["RESEND_API_KEY"] });
  expect(loadConfig(required).email).toEqual({
    missing: ["EMAIL_FROM", "RESEND_API_KEY", "BETTER_AUTH_URL"],
  });
});

const slack = {
  SLACK_SIGNING_SECRET: "slack-signing-secret",
  SLACK_USER_TOKEN: "xoxp-test-token",
  BETTER_AUTH_URL: "https://trail.example",
};

test("Slack auto-link is on only with signing secret, user token and BETTER_AUTH_URL", () => {
  expect(loadConfig({ ...required, ...slack }).slack).toEqual({
    signingSecret: "slack-signing-secret",
    userToken: "xoxp-test-token",
    products: null,
  });
  expect(
    loadConfig({ ...required, ...slack, BETTER_AUTH_URL: undefined }).slack,
  ).toEqual({ missing: ["BETTER_AUTH_URL"], partial: true });
  expect(
    loadConfig({ ...required, ...slack, SLACK_USER_TOKEN: "" }).slack,
  ).toEqual({ missing: ["SLACK_USER_TOKEN"], partial: true });
  expect(loadConfig({ ...required, SLACK_PRODUCTS: " , " }).slack).toEqual({
    missing: ["SLACK_SIGNING_SECRET", "SLACK_USER_TOKEN", "BETTER_AUTH_URL"],
    partial: false,
  });
  expect(loadConfig(required).slack).toEqual({
    missing: ["SLACK_SIGNING_SECRET", "SLACK_USER_TOKEN", "BETTER_AUTH_URL"],
    partial: false,
  });
});

const files = {
  FILES_ENDPOINT: "https://storage.example",
  FILES_BUCKET: "trail-files",
  FILES_ACCESS_KEY_ID: "tid_test",
  FILES_SECRET_ACCESS_KEY: "tsec_test",
};

test("file storage is on only with all four of its variables, and never with the backup's", () => {
  expect(loadConfig({ ...required, ...files }).files).toEqual({
    endpoint: "https://storage.example",
    bucket: "trail-files",
    accessKeyId: "tid_test",
    secretAccessKey: "tsec_test",
  });
  // as fly.toml alone leaves it
  expect(
    loadConfig({ ...required, FILES_ENDPOINT: files.FILES_ENDPOINT }).files,
  ).toEqual({
    missing: ["FILES_BUCKET", "FILES_ACCESS_KEY_ID", "FILES_SECRET_ACCESS_KEY"],
    partial: true,
  });
  expect(
    loadConfig({
      ...required,
      BUCKET_NAME: "backups",
      AWS_ENDPOINT_URL_S3: "https://storage.example",
      AWS_ACCESS_KEY_ID: "tid_backup",
      AWS_SECRET_ACCESS_KEY: "tsec_backup",
    }).files,
  ).toEqual({ missing: Object.keys(files), partial: false });
});

test.each([
  ["FILES_BUCKET", "evil.example/x"],
  ["FILES_ENDPOINT", "file:///etc"],
])("%s refuses %j", (name, value) => {
  expect(() => loadConfig({ ...required, ...files, [name]: value })).toThrow(
    name,
  );
});

test("SLACK_PRODUCTS trims, uppercases, deduplicates and treats empty values as all products", () => {
  expect(
    loadConfig({
      ...required,
      ...slack,
      SLACK_PRODUCTS: " app, web , APP , , ops ",
    }).slack,
  ).toEqual({
    signingSecret: "slack-signing-secret",
    userToken: "xoxp-test-token",
    products: ["APP", "WEB", "OPS"],
  });
  expect(
    loadConfig({ ...required, ...slack, SLACK_PRODUCTS: " , , " }).slack,
  ).toEqual({
    signingSecret: "slack-signing-secret",
    userToken: "xoxp-test-token",
    products: null,
  });
});

test.each(["APP, bad key", "A", "TOOLONGKEY123", "APP-1"])(
  "SLACK_PRODUCTS refuses invalid product key %j",
  (value) => {
    expect(() =>
      loadConfig({ ...required, ...slack, SLACK_PRODUCTS: value }),
    ).toThrow("SLACK_PRODUCTS");
  },
);

test("the CLI and db:migrate need only the database path", () => {
  expect(loadDatabaseConfig({}).DATABASE_PATH).toBe("./data/trail.db");
});

test.each([
  ["outside preview mode, every address", {}, undefined],
  ["outside preview mode with an empty HOST", { HOST: "" }, undefined],
  ["outside preview mode with HOST", { HOST: "10.0.0.5" }, "10.0.0.5"],
  ["in preview mode", { TRAIL_PREVIEW_MODE: "1" }, "127.0.0.1"],
  [
    "in preview mode with an empty HOST",
    { TRAIL_PREVIEW_MODE: "1", HOST: "" },
    "127.0.0.1",
  ],
  [
    "in preview mode with HOST",
    { TRAIL_PREVIEW_MODE: "1", HOST: "0.0.0.0" },
    "0.0.0.0",
  ],
])("the address to listen on: %s", (_name, env, host) => {
  expect(loadConfig({ ...required, ...env }).HOST).toBe(host);
});

test("PORT defaults to 3000 and takes a port number", () => {
  expect(loadConfig(required).PORT).toBe(3000);
  expect(loadConfig({ ...required, PORT: "8080" }).PORT).toBe(8080);
});

test.each(["", " ", "abc", "80a", "1.5", "-1", "65536"])(
  "the server refuses to start with PORT=%j",
  (value) => {
    expect(() => loadConfig({ ...required, PORT: value })).toThrow("PORT");
  },
);

test("GITHUB_TOKEN is optional, and empty reads as unset", () => {
  expect(loadConfig({ ...required, GITHUB_TOKEN: "t0ken" }).GITHUB_TOKEN).toBe(
    "t0ken",
  );
  expect(loadConfig({ ...required, GITHUB_TOKEN: "" }).GITHUB_TOKEN).toBe(
    undefined,
  );
  expect(loadConfig(required).GITHUB_TOKEN).toBe(undefined);
});

test.each([undefined, "", "0", "true", "yes", " 1"])(
  "preview mode is off with TRAIL_PREVIEW_MODE=%j",
  (mode) => {
    expect(loadConfig({ ...required, TRAIL_PREVIEW_MODE: mode }).preview).toBe(
      null,
    );
  },
);

test("preview mode starts with no password, and a leftover one is ignored", () => {
  const on = { ...required, TRAIL_PREVIEW_MODE: "1" };
  expect(loadConfig(on).preview).toBe(true);
  const leftover = loadConfig({
    ...on,
    TRAIL_PREVIEW_PASSWORD: "made-up-leftover",
  });
  expect(leftover.preview).toBe(true);
  expect(JSON.stringify(leftover)).not.toContain("made-up-leftover");
});

test.each(["FLY_APP_NAME", "FLY_MACHINE_ID"])(
  "preview mode refuses to start on Fly, where %s is set",
  (variable) => {
    expect(() =>
      loadConfig({
        ...required,
        TRAIL_PREVIEW_MODE: "1",
        [variable]: "made-up-fly-value",
      }),
    ).toThrow(/unset TRAIL_PREVIEW_MODE/);
  },
);

test("on Fly with preview mode off, the server starts", () => {
  expect(
    loadConfig({
      ...required,
      FLY_APP_NAME: "made-up-app",
      FLY_MACHINE_ID: "made-up-machine",
    }).preview,
  ).toBe(null);
});

test("an empty FLY_APP_NAME or FLY_MACHINE_ID doesn't count as Fly", () => {
  expect(
    loadConfig({
      ...required,
      TRAIL_PREVIEW_MODE: "1",
      FLY_APP_NAME: "",
      FLY_MACHINE_ID: "",
    }).preview,
  ).toBe(true);
});

test("TRAIL_ASK_PERSON is a trimmed name, absent when blank, refused past the length waiting_on takes", () => {
  const person = (TRAIL_ASK_PERSON?: string) =>
    loadConfig({ ...required, TRAIL_ASK_PERSON }).TRAIL_ASK_PERSON;
  expect(person(" Maya ")).toBe("Maya");
  expect(person(" ")).toBeUndefined();
  expect(person()).toBeUndefined();
  expect(() => person("x".repeat(61))).toThrow(/TRAIL_ASK_PERSON/);
});
