import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, desc, eq, gt, lt, or } from "drizzle-orm";
import { afterAll, expect, test } from "vitest";
import { migrate, openDatabase } from "./client.js";
import { newId } from "./id.js";
import {
  activityEvent,
  actor,
  apiKey,
  apiKeyMessagePeer,
  apiKeyProduct,
  type BotAccessScopeSpec,
  botAccessRequest,
  comment,
  idempotencyKey,
  invite,
  issue,
  issueLabel,
  issueLink,
  label,
  messagingModes,
  messagingPeerScopes,
  product,
  productMember,
  productStatusUpdate,
  project,
  projectHealths,
} from "./schema.js";

const dir = mkdtempSync(join(tmpdir(), "trail-schema-"));
const db = openDatabase(join(dir, "trail.db"));
migrate(db);
afterAll(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const sqlite = db.$client;
const errorCode = (write: () => unknown) => {
  try {
    write();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "no error";
};

const planOf = (query: { sql: string; params: unknown[] }) =>
  sqlite
    .prepare(`explain query plan ${query.sql}`)
    .all(...query.params)
    .map((row) => (row as { detail: string }).detail)
    .join(" | ");

const bot = db
  .insert(actor)
  .values({ kind: "bot", displayName: "builder" })
  .returning()
  .get();
const human = db
  .insert(actor)
  .values({ kind: "human", displayName: "Maya Chen", githubId: 1001 })
  .returning()
  .get();
const proj = db
  .insert(product)
  .values({ key: "TRL", name: "trail", createdBy: bot.id })
  .returning()
  .get();

test("a valid issue round-trips with its defaults", () => {
  const created = db
    .insert(issue)
    .values({
      productId: proj.id,
      number: 1,
      type: "issue",
      title: "Ship schema",
      createdBy: bot.id,
    })
    .returning()
    .get();
  const read = db.select().from(issue).where(eq(issue.id, created.id)).get();
  expect(read).toMatchObject({
    status: "open",
    description: "",
    assigneeId: null,
  });
  expect(read?.createdAt).toBeInstanceOf(Date);
  expect(read?.createdAt.getTime()).toBe(created.createdAt.getTime());
});

test.each(["T", "TOOLONGKEY1", "trl", "TR-L", "TRÉ"])(
  "a project key %j is rejected",
  (key) => {
    expect(
      errorCode(() =>
        db.insert(product).values({ key, name: "x", createdBy: bot.id }).run(),
      ),
    ).toBe("SQLITE_CONSTRAINT_CHECK");
  },
);

test("a project key is unique", () => {
  expect(
    errorCode(() =>
      db
        .insert(product)
        .values({ key: "TRL", name: "again", createdBy: bot.id })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_UNIQUE");
});

test("an issue number is unique within its project and starts at 1", () => {
  const other = db
    .insert(product)
    .values({ key: "OTH2", name: "other", createdBy: bot.id })
    .returning()
    .get();
  const numbered = (projectId: string, number: number) => () =>
    db
      .insert(issue)
      .values({
        productId: projectId,
        number,
        type: "issue",
        title: "n",
        createdBy: bot.id,
      })
      .run();
  numbered(proj.id, 7)();
  numbered(other.id, 7)();
  expect(errorCode(numbered(proj.id, 7))).toBe("SQLITE_CONSTRAINT_UNIQUE");
  expect(errorCode(numbered(proj.id, 0))).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("an issue in a missing project is rejected", () => {
  expect(
    errorCode(() =>
      db
        .insert(issue)
        .values({
          productId: "nope",
          number: 1,
          type: "issue",
          title: "Orphan",
          createdBy: bot.id,
        })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
});

test("an issue status outside the enum is rejected", () => {
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at) values ('i1', ?, 99, 'issue', 't', 'closed', ?, 0, 0)",
        )
        .run(proj.id, bot.id),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test.each([
  ["triage", 1],
  ["open", 1],
  ["in_progress", 1],
  ["done", null],
  ["canceled", null],
] as const)(
  "an issue in status %s with completed_at %j is rejected",
  (status, completedAt) => {
    expect(
      errorCode(() =>
        sqlite
          .prepare(
            "insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at, completed_at) values ('i-c', ?, 98, 'issue', 't', ?, ?, 0, 0, ?)",
          )
          .run(proj.id, status, bot.id, completedAt),
      ),
    ).toBe("SQLITE_CONSTRAINT_CHECK");
  },
);

test("an actor kind outside the enum is rejected", () => {
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into actor (id, kind, display_name, created_at) values ('a1', 'robot', 'r', 0)",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a bot cannot carry a GitHub id", () => {
  expect(
    errorCode(() =>
      db
        .insert(actor)
        .values({ kind: "bot", displayName: "b", githubId: 1 })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("an api key belongs to a bot, never a human", () => {
  const key = { prefix: "trl_abc", hash: "a".repeat(64) };
  db.insert(apiKey)
    .values({ actorId: bot.id, ...key })
    .run();
  expect(
    errorCode(() =>
      db
        .insert(apiKey)
        .values({ actorId: human.id, prefix: "trl_def", hash: key.hash })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
});

test("an activity payload must be valid JSON", () => {
  const event = {
    actorId: bot.id,
    subjectType: "project" as const,
    subjectId: proj.id,
  };
  const stored = db
    .insert(activityEvent)
    .values({ ...event, action: "created", payload: { name: "trail" } })
    .returning()
    .get();
  expect(stored.payload).toEqual({ name: "trail" });
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into activity_event (id, seq, actor_id, subject_type, subject_id, action, payload, created_at) values ('e1', -1, ?, 'project', ?, 'created', '{oops', 0)",
        )
        .run(bot.id, proj.id),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a timestamp column refuses text", () => {
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into actor (id, kind, display_name, created_at) values ('a2', 'bot', 'b', 'yesterday')",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_DATATYPE");
});

// the shape service listIssues sends for a project with no status filter, first page and later
test.each([
  ["first page", eq(issue.productId, proj.id)],
  [
    "after a cursor",
    and(
      eq(issue.productId, proj.id),
      or(
        lt(issue.createdAt, new Date(1)),
        and(eq(issue.createdAt, new Date(1)), lt(issue.id, "x")),
      ),
    ),
  ],
])(
  "a project's issue list, %s, is read in index order with no sort",
  (_, where) => {
    const plan = planOf(
      db
        .select()
        .from(issue)
        .where(where)
        .orderBy(desc(issue.createdAt), desc(issue.id))
        .limit(51)
        .toSQL(),
    );
    expect(plan).toContain("issue_product_created_idx");
    expect(plan).not.toContain("TEMP B-TREE");
  },
);

let nextNumber = 1000;
const newIssue =
  (fields: Partial<typeof issue.$inferInsert> = {}) =>
  () =>
    db
      .insert(issue)
      .values({
        productId: proj.id,
        number: nextNumber++,
        type: "issue",
        title: "t",
        createdBy: bot.id,
        ...fields,
      })
      .returning()
      .get();

test("an issue has no estimate and no priority until given one", () => {
  expect(newIssue()()).toMatchObject({
    estimate: null,
    priority: 0,
    completedAt: null,
    externalRef: null,
    sourceAuthor: null,
  });
  expect(newIssue({ estimate: 1.5, priority: 4 })()).toMatchObject({
    estimate: 1.5,
    priority: 4,
  });
});

test.each([{ estimate: -0.5 }, { priority: 5 }, { priority: -1 }])(
  "an issue with %j is rejected",
  (fields) => {
    expect(errorCode(newIssue(fields))).toBe("SQLITE_CONSTRAINT_CHECK");
  },
);

test("an issue's source status is null until given, and at most 200 characters", () => {
  expect(newIssue()().sourceStatus).toBeNull();
  expect(newIssue({ sourceStatus: "In Review" })().sourceStatus).toBe(
    "In Review",
  );
  expect(newIssue({ sourceStatus: "x".repeat(200) })().sourceStatus).toBe(
    "x".repeat(200),
  );
  expect(errorCode(newIssue({ sourceStatus: "x".repeat(201) }))).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
});

test("an issue's external ref is unique within its project only", () => {
  const other = db
    .insert(product)
    .values({ key: "REF", name: "refs", createdBy: bot.id })
    .returning()
    .get();
  newIssue({ externalRef: "ABC-1" })();
  newIssue({ externalRef: "ABC-1", productId: other.id })();
  newIssue()();
  newIssue()();
  expect(errorCode(newIssue({ externalRef: "ABC-1" }))).toBe(
    "SQLITE_CONSTRAINT_UNIQUE",
  );
});

test("a project's external ref is unique across projects", () => {
  const withRef = (key: string) => () =>
    db
      .insert(product)
      .values({ key, name: "p", createdBy: bot.id, externalRef: "P-ABC-9" })
      .run();
  withRef("EXA")();
  expect(errorCode(withRef("EXB"))).toBe("SQLITE_CONSTRAINT_UNIQUE");
});

test("a comment's external ref is unique within its issue only", () => {
  const first = newIssue()();
  const second = newIssue()();
  const commentOn = (issueId: string) => () =>
    db
      .insert(comment)
      .values({
        issueId,
        authorId: bot.id,
        body: "imported",
        externalRef: "c-1",
        sourceAuthor: "Maya Chen",
      })
      .run();
  commentOn(first.id)();
  commentOn(second.id)();
  expect(errorCode(commentOn(first.id))).toBe("SQLITE_CONSTRAINT_UNIQUE");
});

test("a label name is unique within its project and non-empty", () => {
  const other = db
    .insert(product)
    .values({ key: "LBL", name: "labels", createdBy: bot.id })
    .returning()
    .get();
  const labelIn = (projectId: string, name: string) => () =>
    db.insert(label).values({ productId: projectId, name }).run();
  labelIn(proj.id, "bug")();
  labelIn(other.id, "bug")();
  expect(errorCode(labelIn(proj.id, "bug"))).toBe("SQLITE_CONSTRAINT_UNIQUE");
  expect(errorCode(labelIn(proj.id, ""))).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a label name collides regardless of ASCII case, within its project only", () => {
  const other = db
    .insert(product)
    .values({ key: "LBC", name: "label case", createdBy: bot.id })
    .returning()
    .get();
  const labelIn = (projectId: string, name: string) => () =>
    db.insert(label).values({ productId: projectId, name }).run();
  labelIn(proj.id, "Foo")();
  labelIn(other.id, "foo")();
  expect(errorCode(labelIn(proj.id, "foo"))).toBe("SQLITE_CONSTRAINT_UNIQUE");
  expect(
    db
      .select({ name: label.name })
      .from(label)
      .where(eq(label.productId, proj.id))
      .all()
      .map((l) => l.name),
  ).toContain("Foo");
});

test("an issue takes labels from its own project only, and loses them with the label", () => {
  const other = db
    .insert(product)
    .values({ key: "LBX", name: "elsewhere", createdBy: bot.id })
    .returning()
    .get();
  const labelIn = (projectId: string) =>
    db
      .insert(label)
      .values({ productId: projectId, name: "feature" })
      .returning()
      .get();
  const own = labelIn(proj.id);
  const foreign = labelIn(other.id);
  const labeled = newIssue()();

  db.insert(issueLabel)
    .values({ issueId: labeled.id, labelId: own.id, productId: proj.id })
    .run();
  expect(
    errorCode(() =>
      db
        .insert(issueLabel)
        .values({
          issueId: labeled.id,
          labelId: foreign.id,
          productId: proj.id,
        })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  expect(
    errorCode(() =>
      db
        .insert(issueLabel)
        .values({
          issueId: labeled.id,
          labelId: foreign.id,
          productId: other.id,
        })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");

  db.delete(label).where(eq(label.id, own.id)).run();
  expect(
    db
      .select()
      .from(issueLabel)
      .where(eq(issueLabel.issueId, labeled.id))
      .all(),
  ).toEqual([]);
});

test("an issue links a url once", () => {
  const linked = newIssue()();
  const link =
    (url: string, title = "PR #12") =>
    () =>
      db.insert(issueLink).values({ issueId: linked.id, url, title }).run();
  link("https://github.com/x/trail/pull/12")();
  expect(errorCode(link("https://github.com/x/trail/pull/12"))).toBe(
    "SQLITE_CONSTRAINT_UNIQUE",
  );
  expect(errorCode(link(""))).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(errorCode(link("https://example.com", ""))).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
});

test("a status update needs a body and a known health", () => {
  const update =
    (fields: Partial<typeof productStatusUpdate.$inferInsert>) => () =>
      db
        .insert(productStatusUpdate)
        .values({
          productId: proj.id,
          authorId: bot.id,
          body: "on schedule",
          health: "on_track",
          ...fields,
        })
        .run();
  for (const health of projectHealths) update({ health })();
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into project_status_update (id, project_id, author_id, body, health, created_at) values ('s1', ?, ?, 'b', 'late', 0)",
        )
        .run(proj.id, bot.id),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(errorCode(update({ body: "" }))).toBe("SQLITE_CONSTRAINT_CHECK");
  update({ externalRef: "su-1", sourceAuthor: "Maya Chen" })();
  expect(errorCode(update({ externalRef: "su-1" }))).toBe(
    "SQLITE_CONSTRAINT_UNIQUE",
  );
});

// the shape a newest-first status update list sends
test("a project's status updates are read newest first in index order", () => {
  const query = db
    .select()
    .from(productStatusUpdate)
    .where(eq(productStatusUpdate.productId, proj.id))
    .orderBy(desc(productStatusUpdate.createdAt), desc(productStatusUpdate.id))
    .limit(51)
    .toSQL();
  expect(planOf(query)).toContain("product_status_update_product_created_idx");
  expect(planOf(query)).not.toContain("TEMP B-TREE");
});

test("an idempotency key is per actor, and stores the first response", () => {
  const remember =
    (actorId: string, response: unknown = { id: "p1" }) =>
    () =>
      db
        .insert(idempotencyKey)
        .values({
          actorId,
          key: "req-1",
          scope: "project.create",
          requestHash: "a".repeat(64),
          response,
        })
        .run();
  remember(bot.id)();
  remember(human.id)();
  expect(errorCode(remember(bot.id))).toBe("SQLITE_CONSTRAINT_PRIMARYKEY");
  expect(
    db
      .select()
      .from(idempotencyKey)
      .where(eq(idempotencyKey.actorId, bot.id))
      .get(),
  ).toMatchObject({ scope: "project.create", response: { id: "p1" } });
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into idempotency_key (actor_id, key, scope, request_hash, response, created_at) values (?, 'req-2', 'project.create', 'h', '{oops', 0)",
        )
        .run(bot.id),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a bot name and a bot label are each unique among bots", () => {
  const newActor = (fields: Partial<typeof actor.$inferInsert>) => () =>
    db
      .insert(actor)
      .values({ kind: "bot", displayName: "unique-bot", ...fields })
      .run();
  newActor({ label: "agent-1" })();
  newActor({ kind: "human", displayName: "unique-bot", label: "agent-1" })();
  newActor({ kind: "human", displayName: "unique-bot" })();
  newActor({ displayName: "other-bot" })();
  newActor({ displayName: "third-bot" })();
  expect(errorCode(newActor({}))).toBe("SQLITE_CONSTRAINT_UNIQUE");
  expect(
    errorCode(newActor({ displayName: "fourth-bot", label: "agent-1" })),
  ).toBe("SQLITE_CONSTRAINT_UNIQUE");
});

const newEvent = (fields: Partial<typeof activityEvent.$inferInsert> = {}) =>
  db
    .insert(activityEvent)
    .values({
      actorId: bot.id,
      subjectType: "product",
      subjectId: proj.id,
      productId: proj.id,
      action: "product.updated",
      ...fields,
    })
    .returning()
    .get();

test("events take seq in the order they are written, whatever their ids and clock", () => {
  const sameMs = new Date(5_000);
  const written = ["e-z", "e-m", "e-a"].map((id) =>
    newEvent({ id, createdAt: sameMs }),
  );
  const backwardsClock = newEvent({ createdAt: new Date(1) });

  const seqs = [...written, backwardsClock].map((e) => e.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(new Set(seqs).size).toBe(4);
});

test("a second connection's events continue the same seq", () => {
  const second = openDatabase(sqlite.name);
  const mine = newEvent();
  const theirs = second
    .insert(activityEvent)
    .values({
      actorId: bot.id,
      subjectType: "project",
      subjectId: proj.id,
      action: "project.updated",
    })
    .returning()
    .get();
  const mineAgain = newEvent();
  second.$client.close();

  expect(theirs.seq).toBe(mine.seq + 1);
  expect(mineAgain.seq).toBe(theirs.seq + 1);
});

test("a raw insert that names no seq is refused, not left out of the feed", () => {
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into activity_event (id, actor_id, subject_type, subject_id, action, created_at) values ('e-raw', ?, 'project', ?, 'created', 0)",
        )
        .run(bot.id, proj.id),
    ),
  ).toBe("SQLITE_CONSTRAINT_NOTNULL");
});

test.each(["status_update", "label"] as const)(
  "an event can be about a %s",
  (subjectType) => {
    expect(
      newEvent({ subjectType, action: `${subjectType}.created` }),
    ).toMatchObject({
      subjectType,
    });
  },
);

// the shapes a resumable feed sends: everything, or one project's or actor's, after a seq
test.each([
  ["all events", gt(activityEvent.seq, 3), "activity_event_seq_unique"],
  [
    "one project",
    and(eq(activityEvent.productId, proj.id), gt(activityEvent.seq, 3)),
    "activity_event_product_seq_idx",
  ],
  [
    "one actor",
    and(eq(activityEvent.actorId, bot.id), gt(activityEvent.seq, 3)),
    "activity_event_actor_seq_idx",
  ],
])("the feed for %s resumes in index order with no sort", (_, where, index) => {
  for (const direction of [asc, desc]) {
    const plan = planOf(
      db
        .select()
        .from(activityEvent)
        .where(where)
        .orderBy(direction(activityEvent.seq))
        .limit(51)
        .toSQL(),
    );
    expect(plan).toContain(index);
    expect(plan).not.toContain("TEMP B-TREE");
  }
});

test("a human carries a lowercased GitHub login, unique among actors; a bot carries none", () => {
  const withLogin =
    (githubLogin: string, kind: "human" | "bot" = "human") =>
    () =>
      db.insert(actor).values({ kind, displayName: "p", githubLogin }).run();
  withLogin("octo-cat9")();
  expect(errorCode(withLogin("octo-cat9"))).toBe("SQLITE_CONSTRAINT_UNIQUE");
  expect(errorCode(withLogin("builder-bot", "bot"))).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(errorCode(withLogin("a".repeat(39)))).toBe("no error");
});

const malformedLogins = [
  "",
  "Octocat",
  "-octocat",
  "octocat-",
  "octo--cat",
  "octo_cat",
  "octo.cat",
  "a".repeat(40),
];

test.each(malformedLogins)("a GitHub login %j is rejected", (githubLogin) => {
  expect(
    errorCode(() =>
      db
        .insert(actor)
        .values({ kind: "human", displayName: "p", githubLogin })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test.each(malformedLogins)("an invite for %j is rejected", (username) => {
  expect(
    errorCode(() =>
      db.insert(invite).values({ username, invitedBy: human.id }).run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a username is invited once, and its projects must exist", () => {
  const once = db
    .insert(invite)
    .values({ username: "once", invitedBy: human.id })
    .returning()
    .get();
  expect(
    errorCode(() =>
      db.insert(invite).values({ username: "once", invitedBy: human.id }).run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_UNIQUE");
  const member = (inviteId: number, projectId: string) => () =>
    db.insert(productMember).values({ inviteId, productId: projectId }).run();
  member(once.id, proj.id)();
  expect(errorCode(member(once.id, proj.id))).toBe(
    "SQLITE_CONSTRAINT_PRIMARYKEY",
  );
  expect(errorCode(member(once.id + 1000, proj.id))).toBe(
    "SQLITE_CONSTRAINT_FOREIGNKEY",
  );
  expect(errorCode(member(once.id, "nope"))).toBe(
    "SQLITE_CONSTRAINT_FOREIGNKEY",
  );
});

test("an invite binds one GitHub id, never held by another invite", () => {
  const pending = db
    .insert(invite)
    .values({ username: "binds", invitedBy: human.id })
    .returning()
    .get();
  expect(pending.githubId).toBeNull();
  const bind = (username: string, githubId: number) => () =>
    db
      .update(invite)
      .set({ githubId })
      .where(eq(invite.username, username))
      .run();
  bind("binds", 4001)();
  db.insert(invite)
    .values({ username: "binds-too", invitedBy: human.id })
    .run();
  expect(errorCode(bind("binds-too", 4001))).toBe("SQLITE_CONSTRAINT_UNIQUE");
  expect(errorCode(bind("binds-too", 4002))).toBe("no error");
});

test("an invite's GitHub id, once bound, is never rewritten or cleared", () => {
  db.insert(invite)
    .values({ username: "pinned", invitedBy: human.id, githubId: 4101 })
    .run();
  const rebind = (githubId: number | null) => () =>
    db
      .update(invite)
      .set({ githubId })
      .where(eq(invite.username, "pinned"))
      .run();
  expect(errorCode(rebind(4102))).toBe("SQLITE_CONSTRAINT_TRIGGER");
  expect(errorCode(rebind(null))).toBe("SQLITE_CONSTRAINT_TRIGGER");
  expect(errorCode(rebind(4101))).toBe("no error");
  expect(
    db.select().from(invite).where(eq(invite.username, "pinned")).get()
      ?.githubId,
  ).toBe(4101);
});

test("one human at most is the owner, and a bot never is", () => {
  const person = (isOwner: boolean, kind: "human" | "bot" = "human") =>
    db
      .insert(actor)
      .values({ kind, displayName: `owner-${newId()}`, isOwner })
      .returning();
  expect(
    db
      .insert(actor)
      .values({ kind: "human", displayName: "p" })
      .returning()
      .get().isOwner,
  ).toBe(false);
  expect(errorCode(() => person(true, "bot").get())).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into actor (id, kind, display_name, is_owner, created_at) values ('o2', 'human', 'p', 2, 0)",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  const owner = person(true).get();
  expect(owner.isOwner).toBe(true);
  expect(errorCode(() => person(true).get())).toBe("SQLITE_CONSTRAINT_UNIQUE");
  expect(errorCode(() => person(false).get())).toBe("no error");
});

test("removing an invite drops its projects and keeps the person's actor and writing", () => {
  const other = db
    .insert(product)
    .values({ key: "MBR", name: "members", createdBy: bot.id })
    .returning()
    .get();
  const leaver = db
    .insert(invite)
    .values({ username: "leaver", invitedBy: human.id })
    .returning()
    .get();
  db.insert(productMember)
    .values([
      { inviteId: leaver.id, productId: proj.id },
      { inviteId: leaver.id, productId: other.id },
    ])
    .run();
  const person = db
    .insert(actor)
    .values({ kind: "human", displayName: "Leaver", githubLogin: "leaver" })
    .returning()
    .get();
  const filed = newIssue({ createdBy: person.id })();
  db.insert(comment)
    .values({ issueId: filed.id, authorId: person.id, body: "mine" })
    .run();

  db.delete(invite).where(eq(invite.username, "leaver")).run();

  expect(
    db
      .select()
      .from(productMember)
      .where(eq(productMember.inviteId, leaver.id))
      .all(),
  ).toEqual([]);
  expect(
    db.select().from(actor).where(eq(actor.id, person.id)).get(),
  ).toMatchObject({ githubLogin: "leaver" });
  expect(
    db.select().from(issue).where(eq(issue.createdBy, person.id)).all(),
  ).toHaveLength(1);
  expect(
    db.select().from(comment).where(eq(comment.authorId, person.id)).all(),
  ).toHaveLength(1);
});

test("a project with issues cannot be deleted; one without drops its memberships", () => {
  const empty = db
    .insert(product)
    .values({ key: "GONE", name: "gone", createdBy: bot.id })
    .returning()
    .get();
  const viewer = db
    .insert(invite)
    .values({ username: "viewer", invitedBy: human.id })
    .returning()
    .get();
  db.insert(productMember)
    .values([
      { inviteId: viewer.id, productId: proj.id },
      { inviteId: viewer.id, productId: empty.id },
    ])
    .run();

  expect(
    errorCode(() => db.delete(product).where(eq(product.id, proj.id)).run()),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  db.delete(product).where(eq(product.id, empty.id)).run();

  expect(
    db
      .select({ projectId: productMember.productId })
      .from(productMember)
      .where(eq(productMember.inviteId, viewer.id))
      .all(),
  ).toEqual([{ projectId: proj.id }]);
});

test.each([
  [
    "an invite's projects",
    eq(productMember.inviteId, 1),
    "sqlite_autoindex_product_member_1",
  ],
  [
    "a project's invites",
    eq(productMember.productId, proj.id),
    "product_member_product_invite_idx",
  ],
])("%s are read from an index alone", (_, where, index) => {
  const plan = planOf(db.select().from(productMember).where(where).toSQL());
  expect(plan).toContain(index);
  expect(plan).not.toContain("SCAN");
});

test("a key's actions are null or a set of known actions, and round-trip as an array", () => {
  const unscoped = db
    .insert(apiKey)
    .values({ actorId: bot.id, prefix: "trl_act0", hash: "c".repeat(64) })
    .returning()
    .get();
  const scoped = db
    .insert(apiKey)
    .values({
      actorId: bot.id,
      prefix: "trl_act1",
      hash: "c".repeat(64),
      actions: ["read", "issues", "comments", "status_updates", "admin"],
    })
    .returning()
    .get();
  expect(unscoped.actions).toBeNull();
  expect(
    db.select().from(apiKey).where(eq(apiKey.id, scoped.id)).get()?.actions,
  ).toEqual(["read", "issues", "comments", "status_updates", "admin"]);
});

test.each([
  ["malformed JSON", '["read"'],
  ["a non-array", '{"read":true}'],
  ["a bare string", '"read"'],
  ["an empty array", "[]"],
  ["a duplicate", '["read","issues","read"]'],
  [
    "a duplicate past the third slot",
    '["read","issues","comments","admin","admin"]',
  ],
  ["an unknown action", '["read","write"]'],
  ["a null member", '["read",null]'],
  ["a nested array", '[["read"]]'],
  [
    "more members than actions",
    '["read","issues","comments","status_updates","admin","read"]',
  ],
])("a key's actions as %s are rejected", (_, actions) => {
  expect(
    errorCode(() =>
      sqlite
        .prepare(
          "insert into api_key (id, actor_id, prefix, hash, created_at, actions) values (?, ?, ?, ?, 0, ?)",
        )
        .run(newId(), bot.id, `trl_${newId()}`, "d".repeat(64), actions),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a key's allowlist names an existing key and project, each pair once", () => {
  const key = db
    .insert(apiKey)
    .values({ actorId: bot.id, prefix: "trl_allow", hash: "e".repeat(64) })
    .returning()
    .get();
  db.insert(apiKeyProduct)
    .values({ apiKeyId: key.id, productId: proj.id })
    .run();

  expect(
    errorCode(() =>
      db
        .insert(apiKeyProduct)
        .values({ apiKeyId: key.id, productId: proj.id })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_PRIMARYKEY");
  expect(
    errorCode(() =>
      db
        .insert(apiKeyProduct)
        .values({ apiKeyId: "no-such-key", productId: proj.id })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  expect(
    errorCode(() =>
      db
        .insert(apiKeyProduct)
        .values({ apiKeyId: key.id, productId: "no-such-project" })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
});

test("deleting a key drops its allowlist; a project on an allowlist cannot be deleted", () => {
  const scopedTo = db
    .insert(product)
    .values({ key: "BTA", name: "beta product", createdBy: bot.id })
    .returning()
    .get();
  const key = db
    .insert(apiKey)
    .values({ actorId: bot.id, prefix: "trl_gone", hash: "f".repeat(64) })
    .returning()
    .get();
  db.insert(apiKeyProduct)
    .values({ apiKeyId: key.id, productId: scopedTo.id })
    .run();

  expect(
    errorCode(() =>
      db.delete(product).where(eq(product.id, scopedTo.id)).run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");

  db.delete(apiKey).where(eq(apiKey.id, key.id)).run();
  expect(
    db
      .select()
      .from(apiKeyProduct)
      .where(eq(apiKeyProduct.apiKeyId, key.id))
      .all(),
  ).toEqual([]);
  db.delete(product).where(eq(product.id, scopedTo.id)).run();
});

test.each([
  [
    "a key's projects",
    eq(apiKeyProduct.apiKeyId, "k"),
    "sqlite_autoindex_api_key_product_1",
  ],
  [
    "a project's keys",
    eq(apiKeyProduct.productId, proj.id),
    "api_key_product_product_key_idx",
  ],
])("%s are read from an index alone", (_, where, index) => {
  const plan = planOf(db.select().from(apiKeyProduct).where(where).toSQL());
  expect(plan).toContain(`USING COVERING INDEX ${index}`);
  expect(plan).not.toContain("SCAN");
});

const newProjectRow =
  (fields: Partial<typeof project.$inferInsert> = {}) =>
  () =>
    db
      .insert(project)
      .values({
        slug: `p-${newId().slice(-12)}`,
        name: "Launch",
        leadId: bot.id,
        createdBy: bot.id,
        ...fields,
      })
      .run();

test.each(["a", "-launch", "Launch", "launch_q4", "l".repeat(40), "launch q4"])(
  "a project slug %j is rejected",
  (slug) => {
    expect(errorCode(newProjectRow({ slug }))).toBe("SQLITE_CONSTRAINT_CHECK");
  },
);

test("a project slug is lowercase letters, digits and hyphens, and unique", () => {
  expect(errorCode(newProjectRow({ slug: "launch-q4" }))).toBe("no error");
  expect(errorCode(newProjectRow({ slug: "q4" }))).toBe("no error");
  expect(errorCode(newProjectRow({ slug: "l".repeat(39) }))).toBe("no error");
  expect(errorCode(newProjectRow({ slug: "launch-q4" }))).toBe(
    "SQLITE_CONSTRAINT_UNIQUE",
  );
});

test.each(["2026-02-30", "2026-2-03", "20261203", "tomorrow"])(
  "a project target date %j is rejected",
  (targetDate) => {
    expect(errorCode(newProjectRow({ targetDate }))).toBe(
      "SQLITE_CONSTRAINT_CHECK",
    );
  },
);

test("a project target date is a calendar day, or none", () => {
  expect(errorCode(newProjectRow({ targetDate: "2028-02-29" }))).toBe(
    "no error",
  );
  expect(errorCode(newProjectRow({ targetDate: null }))).toBe("no error");
});

test.each([
  "http://github.com/acme/trail",
  "https://github.com/acme",
  "https://github.com/acme/",
  "https://github.com//trail",
  "https://github.com/acme/trail/issues",
  "https://github.com/acme/tr ail",
  "https://gitlab.com/acme/trail",
])("a product repo url %j is rejected", (repoUrl) => {
  expect(
    errorCode(() =>
      db.update(product).set({ repoUrl }).where(eq(product.id, proj.id)).run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a product repo url is a GitHub repository, or none", () => {
  for (const repoUrl of ["https://github.com/acme/trail.web", null]) {
    expect(
      errorCode(() =>
        db
          .update(product)
          .set({ repoUrl })
          .where(eq(product.id, proj.id))
          .run(),
      ),
    ).toBe("no error");
  }
});

test("an api key defaults to non-inbox-only, and inbox-only keys refuse tracker actions", () => {
  const standard = db
    .insert(apiKey)
    .values({ actorId: bot.id, prefix: "trl_std1", hash: "1".repeat(64) })
    .returning()
    .get();
  const inboxOnly = db
    .insert(apiKey)
    .values({
      actorId: bot.id,
      prefix: "trl_inb1",
      hash: "2".repeat(64),
      inboxOnly: true,
    })
    .returning()
    .get();

  expect(standard.inboxOnly).toBe(false);
  expect(standard.messagingMode).toBe("send");
  expect(standard.messagingPeers).toBe("all");
  expect(inboxOnly.inboxOnly).toBe(true);
  expect(inboxOnly.actions).toBeNull();
  expect(
    errorCode(() =>
      db
        .insert(apiKey)
        .values({
          actorId: bot.id,
          prefix: "trl_bad1",
          hash: "3".repeat(64),
          inboxOnly: true,
          actions: ["read"],
        })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a bot access signup request round-trips through approval and claim", () => {
  const requestedScope: BotAccessScopeSpec = {
    inboxOnly: false,
    products: [proj.id],
    projects: null,
    actions: ["read", "issues"],
    messaging: { mode: "send", peers: "scoped", bots: [bot.id] },
  };
  const approvedScope: BotAccessScopeSpec = {
    inboxOnly: true,
    products: null,
    projects: null,
    actions: null,
    messaging: { mode: "reply_only", peers: "scoped", bots: [] },
  };
  const expiresAt = new Date(Date.now() + 600_000);
  const created = db
    .insert(botAccessRequest)
    .values({
      kind: "signup",
      userCode: "ABCD-EFGH",
      pollTokenHash: "4".repeat(64),
      requestedName: "signup-bot",
      requestedLabel: "agent-signup",
      requestedTitle: "Helper",
      requestedScope,
      expiresAt,
    })
    .returning()
    .get();

  expect(created).toMatchObject({
    kind: "signup",
    status: "pending",
    userCode: "ABCD-EFGH",
    failedCodeAttempts: 0,
    requestedName: "signup-bot",
    requestedLabel: "agent-signup",
    requestedTitle: "Helper",
    approvedName: null,
    actorId: null,
    apiKeyId: null,
    requestedScope,
    approvedScope: null,
    decidedByActorId: null,
    decidedAt: null,
    claimedAt: null,
  });
  expect(created.createdAt).toBeInstanceOf(Date);
  expect(created.expiresAt.getTime()).toBe(expiresAt.getTime());

  const decidedAt = new Date(Date.now() + 1_000);
  const approved = db
    .update(botAccessRequest)
    .set({
      status: "approved",
      approvedName: "signup-bot-renamed",
      approvedScope,
      decidedByActorId: human.id,
      decidedAt,
    })
    .where(eq(botAccessRequest.id, created.id))
    .returning()
    .get();
  expect(approved).toMatchObject({
    status: "approved",
    approvedName: "signup-bot-renamed",
    approvedScope,
    decidedByActorId: human.id,
    claimedAt: null,
  });

  const claimedAt = new Date(Date.now() + 2_000);
  const claimed = db
    .update(botAccessRequest)
    .set({
      status: "claimed",
      actorId: bot.id,
      claimedAt,
    })
    .where(eq(botAccessRequest.id, created.id))
    .returning()
    .get();
  expect(claimed.status).toBe("claimed");
  expect(claimed.actorId).toBe(bot.id);
  expect(claimed.claimedAt?.getTime()).toBe(claimedAt.getTime());
});

test("a scope-edit request cascades when its key is deleted", () => {
  const key = db
    .insert(apiKey)
    .values({ actorId: bot.id, prefix: "trl_edt1", hash: "5".repeat(64) })
    .returning()
    .get();
  const req = db
    .insert(botAccessRequest)
    .values({
      kind: "scope_edit",
      userCode: "WXYZ-2345",
      pollTokenHash: "6".repeat(64),
      actorId: bot.id,
      apiKeyId: key.id,
      requestedScope: { products: [proj.id], actions: ["read", "comments"] },
      expiresAt: new Date(Date.now() + 600_000),
    })
    .returning()
    .get();

  db.delete(apiKey).where(eq(apiKey.id, key.id)).run();
  expect(
    db
      .select()
      .from(botAccessRequest)
      .where(eq(botAccessRequest.id, req.id))
      .get(),
  ).toBeUndefined();
});

test.each([
  [
    "by poll token hash",
    eq(botAccessRequest.pollTokenHash, "4".repeat(64)),
    "bot_access_request_poll_token_hash_unique",
  ],
  [
    "pending unexpired",
    and(
      eq(botAccessRequest.status, "pending"),
      gt(botAccessRequest.expiresAt, new Date(1_000)),
    ),
    "bot_access_request_status_expires_idx",
  ],
  [
    "by user code",
    eq(botAccessRequest.userCode, "ABCD-EFGH"),
    "bot_access_request_user_code_idx",
  ],
  [
    "pending by user code",
    and(
      eq(botAccessRequest.status, "pending"),
      eq(botAccessRequest.userCode, "ABCD-EFGH"),
    ),
    "bot_access_request_pending_user_code_unique",
  ],
  [
    "by api key",
    eq(botAccessRequest.apiKeyId, "k1"),
    "bot_access_request_api_key_idx",
  ],
])("bot access request lookup %s reads from its index", (_, where, index) => {
  const plan = planOf(db.select().from(botAccessRequest).where(where).toSQL());
  expect(plan).toContain(index);
  expect(plan).not.toContain("SCAN");
});

test("an api key round-trips messaging mode, peer scope, and bot allowlist via Drizzle", () => {
  for (const messagingMode of messagingModes) {
    for (const messagingPeers of messagingPeerScopes) {
      const k = db
        .insert(apiKey)
        .values({
          actorId: bot.id,
          prefix: `trl_m_${messagingMode}_${messagingPeers}`,
          hash: "7".repeat(64),
          messagingMode,
          messagingPeers,
        })
        .returning()
        .get();
      expect(k.messagingMode).toBe(messagingMode);
      expect(k.messagingPeers).toBe(messagingPeers);
    }
  }

  const scopedKey = db
    .insert(apiKey)
    .values({
      actorId: bot.id,
      prefix: "trl_peer_drz",
      hash: "8".repeat(64),
      messagingMode: "send",
      messagingPeers: "scoped",
    })
    .returning()
    .get();

  db.insert(apiKeyMessagePeer)
    .values({ apiKeyId: scopedKey.id, botId: bot.id })
    .run();
  expect(
    db
      .select()
      .from(apiKeyMessagePeer)
      .where(eq(apiKeyMessagePeer.apiKeyId, scopedKey.id))
      .all(),
  ).toEqual([{ apiKeyId: scopedKey.id, botId: bot.id, botKind: "bot" }]);

  expect(
    errorCode(() =>
      db
        .insert(apiKeyMessagePeer)
        .values({ apiKeyId: scopedKey.id, botId: human.id })
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");

  const keyPeersPlan = planOf(
    db
      .select({ botId: apiKeyMessagePeer.botId })
      .from(apiKeyMessagePeer)
      .where(eq(apiKeyMessagePeer.apiKeyId, scopedKey.id))
      .toSQL(),
  );
  expect(keyPeersPlan).toContain(
    "USING COVERING INDEX sqlite_autoindex_api_key_message_peer_1",
  );

  const botKeysPlan = planOf(
    db
      .select({ apiKeyId: apiKeyMessagePeer.apiKeyId })
      .from(apiKeyMessagePeer)
      .where(eq(apiKeyMessagePeer.botId, bot.id))
      .toSQL(),
  );
  expect(botKeysPlan).toContain(
    "USING COVERING INDEX api_key_message_peer_bot_key_idx",
  );

  db.delete(apiKey).where(eq(apiKey.id, scopedKey.id)).run();
  expect(
    db
      .select()
      .from(apiKeyMessagePeer)
      .where(eq(apiKeyMessagePeer.apiKeyId, scopedKey.id))
      .all(),
  ).toEqual([]);
});

test("a bot access request locks out after 5 failed code attempts with null decidedByActorId", () => {
  const created = db
    .insert(botAccessRequest)
    .values({
      kind: "signup",
      userCode: "LOCK-0005",
      pollTokenHash: "9".repeat(64),
      requestedName: "lockout-bot",
      requestedScope: { inboxOnly: true },
      expiresAt: new Date(Date.now() + 600_000),
    })
    .returning()
    .get();

  const decidedAt = new Date();
  const lockedOut = db
    .update(botAccessRequest)
    .set({
      failedCodeAttempts: 5,
      status: "denied",
      decidedAt,
      decidedByActorId: null,
    })
    .where(eq(botAccessRequest.id, created.id))
    .returning()
    .get();

  expect(lockedOut).toMatchObject({
    status: "denied",
    failedCodeAttempts: 5,
    decidedByActorId: null,
  });
  expect(lockedOut.decidedAt?.getTime()).toBe(decidedAt.getTime());
});
