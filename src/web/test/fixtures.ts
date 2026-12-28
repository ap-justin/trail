import type { NotesRead } from "@/components/notes";
import type {
  CommentFileView,
  EntryView,
  PersonView,
  ServerInviteView,
  WebActorView,
  WebBotContactView,
  WebBotPageView,
  WebBotRowView,
  WebItemListView,
  WebItemRefView,
  WebItemRowView,
  WebItemView,
  WebMentionsView,
  WebPostedCommentView,
  WebProductDetailView,
  WebProductView,
  WebProjectDetailView,
  WebProjectItemsView,
  WebProjectView,
  WebSinceLastVisitView,
  WebStatusCountsView,
  WebStatusUpdateView,
} from "@/lib/api-types";
import type { Answers } from "@/lib/use-answer-ask";
import type { SinceLastVisit } from "@/lib/use-since-last-visit";

/** A photo URL in the server's real shape: `/api/photos/<actorId>/<64 lowercase hex>`. */
export const photoUrlFor = (actorId: string, hexByte: string) =>
  `/api/photos/${actorId}/${hexByte.repeat(32)}`;

export const alpha: WebActorView = {
  id: "a-alpha",
  name: "Alpha",
  kind: "bot",
  photoUrl: null,
  title: null,
};
/** Alpha with a photo on file. */
export const alphaWithPhoto: WebActorView = {
  ...alpha,
  photoUrl: photoUrlFor("a-alpha", "3f"),
};
export const maya: WebActorView = {
  id: "a-maya",
  name: "Maya Chen",
  kind: "human",
  photoUrl: null,
  title: null,
};

export const trail = { key: "TRL", name: "trail" };

export function commentEntry(
  id: string,
  createdAt: string,
  overrides: Partial<Extract<EntryView, { kind: "comment" }>> = {},
): EntryView {
  return {
    kind: "comment",
    id,
    createdAt,
    actor: alpha,
    product: trail,
    project: null,
    item: {
      key: "TRL-14",
      title: "Team access: invite people",
      type: "issue",
      waitingOn: null,
      ask: null,
      waitingSince: null,
      choices: null,
    },
    comment: {
      id: `c-${id}`,
      body: "Owner-only invite is right.",
      sourceAuthor: null,
    },
    ...overrides,
  };
}

/** A comment entry as the answer to posting it, naming `mentions`, by default nothing. */
export const postedComment = (
  entry: EntryView,
  mentions: Partial<WebMentionsView> = {},
): WebPostedCommentView => ({
  ...entry,
  mentions: { bots: [], items: [], ...mentions },
});

/** A file on a comment, by its name: a wide PNG for an image's, else one that only downloads. */
export function commentFile(
  name: string,
  overrides: Partial<CommentFileView> = {},
): CommentFileView {
  const image = /\.(png|jpe?g|gif|webp)$/.test(name);
  return {
    id: `f-${name}`,
    name,
    size: 21 * 1024,
    type: image ? "image/png" : "application/octet-stream",
    width: image ? 1440 : null,
    height: image ? 900 : null,
    url: `/api/files/f-${name}`,
    ...overrides,
  };
}

export function statusEntry(
  id: string,
  createdAt: string,
  change: Pick<
    Extract<EntryView, { kind: "status_changed" }>,
    "from" | "to"
  > = { from: "in_progress", to: "done" },
): EntryView {
  return {
    kind: "status_changed",
    id,
    createdAt,
    actor: alpha,
    product: trail,
    project: null,
    item: {
      key: "TRL-12",
      title: "Stream the feed over SSE",
      type: "issue",
      waitingOn: null,
      ask: null,
      waitingSince: null,
      choices: null,
    },
    ...change,
  };
}

/** A bot asking someone on TRL-12 (`asked`), or the wait ending (`ask_cleared`). */
export function waitEntry(
  id: string,
  createdAt: string,
  overrides: Partial<
    Extract<EntryView, { kind: "asked" | "ask_cleared" }>
  > = {},
): EntryView {
  return {
    kind: "asked",
    id,
    createdAt,
    actor: alpha,
    product: trail,
    project: null,
    item: {
      key: "TRL-12",
      title: "Stream the feed over SSE",
      type: "issue",
      waitingOn: "Justin",
      ask: "Pick the product that owns search results.",
      waitingSince: createdAt,
      choices: null,
    },
    waitingOn: "Justin",
    ask: "Pick the product that owns search results.",
    ...overrides,
  } as EntryView;
}

export function projectImportedEntry(
  id: string,
  createdAt: string,
  imported: { issues: number; comments: number },
): EntryView {
  return {
    kind: "product_imported",
    id,
    createdAt,
    actor: alpha,
    product: trail,
    project: null,
    item: null,
    imported,
  };
}

export const beta: WebActorView = {
  id: "a-beta",
  name: "Beta",
  kind: "bot",
  photoUrl: null,
  title: null,
};

export function statusUpdate(
  overrides: Partial<WebStatusUpdateView> = {},
): WebStatusUpdateView {
  return {
    id: "su-1",
    body: "SSE feed shipped. Human UI design is in review.",
    health: "on_track",
    author: beta,
    sourceAuthor: null,
    createdAt: "2026-11-11T09:12:00.000Z",
    ...overrides,
  };
}

/** TRL as a row on the products list. */
export function product(
  overrides: Partial<WebProductView> = {},
): WebProductView {
  return {
    ...trail,
    kind: "product",
    description: "Agent-first issue tracker",
    repoUrl: null,
    health: "on_track",
    latestStatusUpdate: statusUpdate(),
    openIssues: 7,
    openTodos: 2,
    projectCount: 0,
    updatedAt: "2026-11-11T09:12:00.000Z",
    ...overrides,
  };
}

export function issueRow(
  overrides: Partial<WebItemRowView> = {},
): WebItemRowView {
  return {
    key: "TRL-17",
    type: "issue",
    title: "Human UI: feed, projects, issue page",
    status: "open",
    priority: 2,
    labels: ["ui", "design"],
    assignee: beta,
    filedFor: null,
    updatedAt: "2026-11-11T11:00:00.000Z",
    waitingOn: null,
    ask: null,
    waitingSince: null,
    choices: null,
    parkedUntil: null,
    ...overrides,
  };
}

export function issueList(
  items: WebItemRowView[],
  counts: Partial<WebItemListView["counts"]["all"]> = {},
): WebItemListView {
  const all = {
    all: 38,
    open: 9,
    in_progress: 3,
    done: 24,
    canceled: 2,
    ...counts,
  };
  const none = { all: 0, open: 0, in_progress: 0, done: 0, canceled: 0 };
  return {
    items,
    nextCursor: null,
    counts: {
      all,
      issue: all,
      todo: none,
      notes: { current: 0, archived: 0 },
    },
    waitingOn: [],
  };
}

export function issue(overrides: Partial<WebItemView> = {}): WebItemView {
  const on = {
    product: trail,
    project: null,
    item: {
      key: "TRL-14",
      title: "Team access",
      type: "issue" as const,
      waitingOn: null,
      ask: null,
      waitingSince: null,
      choices: null,
    },
  };
  return {
    key: "TRL-14",
    type: "issue",
    sourceKey: null,
    product: trail,
    projects: [],
    title: "Team access: invite people by GitHub username",
    description: "Invited people sign in with GitHub.",
    status: "in_progress",
    priority: 2,
    estimate: 6,
    labels: ["auth", "ui"],
    links: [
      {
        url: "https://github.com/example/trail/pull/31",
        title: "Add project_member table and invite API #31",
      },
    ],
    assignee: alpha,
    creator: beta,
    filedFor: null,
    sourceAuthor: null,
    createdAt: "2026-11-09T14:02:00.000Z",
    updatedAt: "2026-11-11T09:44:00.000Z",
    completedAt: null,
    result: null,
    waitingOn: null,
    ask: null,
    waitingSince: null,
    choices: null,
    parkedUntil: null,
    parkedReason: null,
    parkedBy: null,
    waitingSetBy: null,
    waitingOnYou: false,
    workflowState: "in_progress",
    dependsOn: [],
    blockedBy: [],
    blocks: [],
    hiddenBlockers: 0,
    mentions: { bots: [], items: [] },
    about: [],
    notes: [],
    notesCount: { current: 0, archived: 0 },
    timeline: [
      {
        ...on,
        kind: "item_created",
        id: "t1",
        createdAt: "2026-11-09T14:02:00.000Z",
        actor: beta,
        sourceAuthor: null,
        createdAs: "issue",
      },
      {
        ...on,
        kind: "priority_changed",
        id: "t2",
        createdAt: "2026-11-09T14:05:00.000Z",
        actor: alpha,
        from: 0,
        to: 2,
      },
      {
        ...on,
        kind: "comment",
        id: "t3",
        createdAt: "2026-11-10T17:12:00.000Z",
        actor: maya,
        comment: {
          id: "c1",
          body: "Owner only for invites.",
          sourceAuthor: null,
        },
      },
      {
        ...on,
        kind: "status_changed",
        id: "t4",
        createdAt: "2026-11-11T09:44:00.000Z",
        actor: alpha,
        from: "open",
        to: "in_progress",
      },
    ],
    ...overrides,
  };
}

export const people: PersonView[] = [
  {
    username: "jordansmith",
    email: null,
    owner: true,
    pending: false,
    name: "Jordan Smith",
    photoUrl: null,
    products: [],
    invitedAt: null,
  },
  {
    username: "mayachen",
    email: null,
    owner: false,
    pending: false,
    name: "Maya Chen",
    photoUrl: null,
    products: [trail, { key: "DOC", name: "Docs site" }],
    invitedAt: "2026-11-09T10:00:00.000Z",
  },
  {
    username: "alpha-dev",
    email: null,
    owner: false,
    pending: true,
    name: null,
    photoUrl: null,
    products: [{ key: "OPB", name: "OpenBot" }],
    invitedAt: "2026-11-10T10:00:00.000Z",
  },
];

export const allProducts = [
  trail,
  { key: "OPB", name: "OpenBot" },
  { key: "DOC", name: "Docs site" },
];

export const humanUi = { slug: "human-ui", name: "Human UI launch" };
export const teamAccess = { slug: "team-access", name: "Team access" };

/** TRL-15, a todo Alpha planned and owns, in the Human UI launch project. */
export function todo(overrides: Partial<WebItemView> = {}): WebItemView {
  const on = {
    product: trail,
    project: null,
    item: {
      key: "TRL-15",
      title: "Back up the volume",
      type: "todo" as const,
      waitingOn: null,
      ask: null,
      waitingSince: null,
      choices: null,
    },
  };
  return issue({
    key: "TRL-15",
    type: "todo",
    projects: [humanUi],
    title: "Back up the volume with Litestream",
    description: "Stream the SQLite WAL off the Fly volume.",
    labels: ["infra"],
    links: [],
    assignee: alpha,
    creator: alpha,
    timeline: [
      {
        ...on,
        kind: "item_created",
        id: "t1",
        createdAt: "2026-11-11T10:15:00.000Z",
        actor: alpha,
        sourceAuthor: null,
        createdAs: "todo",
      },
      {
        ...on,
        project: humanUi,
        kind: "added_to_project",
        id: "t2",
        createdAt: "2026-11-11T10:16:00.000Z",
        actor: alpha,
      },
    ],
    ...overrides,
  });
}

/** TRL-31, a current note Alpha wrote about TRL-14 and TRL-15. */
export function note(overrides: Partial<WebItemView> = {}): WebItemView {
  const on = {
    product: trail,
    project: null,
    item: {
      key: "TRL-31",
      title: "Why the feed reads newest first",
      type: "note" as const,
      waitingOn: null,
      ask: null,
      waitingSince: null,
      choices: null,
    },
  };
  return issue({
    key: "TRL-31",
    type: "note",
    title: "Why the feed reads newest first",
    description: "People open the feed to see what just happened.",
    status: "current",
    priority: 0,
    estimate: null,
    labels: [],
    links: [],
    assignee: null,
    creator: alpha,
    workflowState: null,
    about: [
      {
        key: "TRL-14",
        title: "Team access",
        type: "issue",
        status: "in_progress",
      },
      {
        key: "TRL-15",
        title: "Back up the volume with Litestream",
        type: "todo",
        status: "open",
      },
    ],
    timeline: [
      {
        ...on,
        kind: "item_created",
        id: "t1",
        createdAt: "2026-11-11T10:20:00.000Z",
        actor: alpha,
        sourceAuthor: null,
        createdAs: "note",
      },
    ],
    ...overrides,
  });
}

type Item = WebItemRefView;
const teamAccessIssue: Item = {
  key: "TRL-14",
  title: "Team access: invite people",
  type: "issue",
  waitingOn: null,
  ask: null,
  waitingSince: null,
  choices: null,
};

export function itemCreatedEntry(
  id: string,
  createdAt: string,
  {
    actor = alpha,
    item = teamAccessIssue,
    createdAs = item.type,
  }: { actor?: WebActorView; item?: Item; createdAs?: Item["type"] } = {},
): EntryView {
  return {
    kind: "item_created",
    id,
    createdAt,
    actor,
    product: trail,
    project: null,
    item,
    sourceAuthor: null,
    createdAs,
  };
}

export function typeChangedEntry(
  id: string,
  createdAt: string,
  {
    from = "issue",
    to = "todo",
  }: { from?: Item["type"]; to?: Item["type"] } = {},
): EntryView {
  return {
    kind: "type_changed",
    id,
    createdAt,
    actor: alpha,
    product: trail,
    project: null,
    item: { ...teamAccessIssue, type: to },
    from,
    to,
  };
}

export function membershipEntry(
  id: string,
  createdAt: string,
  kind: "added_to_project" | "removed_from_project",
): EntryView {
  return {
    kind,
    id,
    createdAt,
    actor: alpha,
    product: trail,
    project: humanUi,
    item: teamAccessIssue,
  };
}

export function productStatusUpdateEntry(
  id: string,
  createdAt: string,
): EntryView {
  return {
    kind: "product_status_update",
    id,
    createdAt,
    actor: alpha,
    product: { key: "OPB", name: "OpenBot" },
    project: null,
    item: null,
    statusUpdate: {
      id: "su-p",
      body: "Webhook retries stall after a 502.",
      health: "at_risk",
      sourceAuthor: null,
    },
  };
}

export function projectStatusUpdateEntry(
  id: string,
  createdAt: string,
): EntryView {
  return {
    kind: "project_status_update",
    id,
    createdAt,
    actor: alpha,
    product: null,
    project: humanUi,
    item: null,
    statusUpdate: {
      id: "su-j",
      body: "Feed and product pages are drawn.",
      health: "at_risk",
      sourceAuthor: null,
    },
  };
}

export function projectEntry(
  id: string,
  createdAt: string,
  kind: "project_created" | "project_updated",
): EntryView {
  const base = {
    id,
    createdAt,
    actor: alpha,
    product: null,
    project: humanUi,
    item: null,
  };
  return kind === "project_created"
    ? { ...base, kind }
    : { ...base, kind, changed: ["goal", "targetDate"] };
}

/** A third bot, with a title; leads the Human UI launch project. */
export const gamma: WebActorView = {
  id: "a-gamma",
  name: "Gamma",
  kind: "bot",
  photoUrl: null,
  title: "Release engineer",
};
export const openBot = { key: "OPB", name: "OpenBot" };
export const docsSite = { key: "DOC", name: "Docs site" };

/** TRL-22, a todo Beta owns. */
export function todoRow(
  overrides: Partial<WebItemRowView> = {},
): WebItemRowView {
  return issueRow({
    key: "TRL-22",
    type: "todo",
    title: "Split Projects into Products and Projects in the nav",
    priority: 3,
    labels: ["ui"],
    updatedAt: "2026-11-11T11:52:00.000Z",
    ...overrides,
  });
}

/** TRL-31, a current note Alpha wrote. */
export function noteRow(
  overrides: Partial<WebItemRowView> = {},
): WebItemRowView {
  return issueRow({
    key: "TRL-31",
    type: "note",
    title: "Why the feed reads newest first",
    status: "current",
    priority: 0,
    labels: [],
    assignee: null,
    updatedAt: "2026-11-11T10:20:00.000Z",
    ...overrides,
  });
}

const tally = (items: WebItemRowView[]): WebStatusCountsView => {
  const of = (status: WebItemRowView["status"]) =>
    items.filter((i) => i.status === status).length;
  return {
    all: items.length,
    open: of("open") + of("triage"),
    in_progress: of("in_progress"),
    done: of("done"),
    canceled: of("canceled"),
  };
};

/** Counts per type and status tab, as the server tallies them, for exactly these rows: notes apart. */
export function countsOf(items: WebItemRowView[]) {
  const notes = items.filter((i) => i.type === "note");
  return {
    all: tally(items.filter((i) => i.type !== "note")),
    issue: tally(items.filter((i) => i.type === "issue")),
    todo: tally(items.filter((i) => i.type === "todo")),
    notes: {
      current: notes.filter((i) => i.status === "current").length,
      archived: notes.filter((i) => i.status === "archived").length,
    },
  };
}

/** A product's item list whose counts are these rows' own. */
export function itemList(items: WebItemRowView[]): WebItemListView {
  return { items, nextCursor: null, counts: countsOf(items), waitingOn: [] };
}

/** A read of these current notes that got every one: its count is theirs. */
export function notesRead(items: WebItemRowView[]): NotesRead {
  return { items, nextCursor: null, total: items.length };
}

/** The Human UI launch project as a row on the projects list. */
export function projectRow(
  overrides: Partial<WebProjectView> = {},
): WebProjectView {
  return {
    ...humanUi,
    goal: "People read the team's work in trail without asking a bot",
    health: "at_risk",
    latestStatusUpdate: statusUpdate({
      id: "su-h",
      body: "Feed and product pages are drawn. Docs site pages wait on the new logo.",
      health: "at_risk",
      author: gamma,
    }),
    lead: gamma,
    targetDate: "2026-12-04",
    products: [docsSite, openBot, trail],
    openCount: 14,
    itemsDone: 18,
    itemsInProgress: 3,
    itemsInScope: 31,
    triageCount: 4,
    workflowCounts: {
      done: 18,
      inProgress: 3,
      ready: 6,
      blocked: 3,
      parked: 0,
      waitingOn: 1,
    },
    updatedAt: "2026-11-11T09:12:00.000Z",
    ...overrides,
  };
}

type WorkflowStepView = WebProjectDetailView["workflow"]["steps"][number];

/** A ready first step in trail, Alpha's. */
export function workflowStep(
  overrides: Partial<WorkflowStepView> = {},
): WorkflowStepView {
  return {
    step: 1,
    stage: 1,
    position: null,
    key: "TRL-40",
    title: "Read steps from the project",
    type: "todo",
    product: trail.key,
    status: "open",
    workflowState: "ready",
    priority: 3,
    estimate: 2,
    assignee: alpha,
    waitingOn: null,
    ask: null,
    waitingSince: null,
    choices: null,
    parkedUntil: null,
    parkedReason: null,
    dependsOn: [],
    blockedBy: [],
    hiddenBlockers: 0,
    blocks: [],
    ...overrides,
  };
}

/** The launch project's 31 steps, as `projectRow` counts them: two finished stages, then two open. */
export function launchSteps(): WorkflowStepView[] {
  const stages: [number, WorkflowStepView["workflowState"], number][] = [
    [1, "done", 10],
    [2, "done", 8],
    [3, "waiting_on", 1],
    [3, "in_progress", 3],
    [3, "ready", 6],
    [4, "blocked", 3],
  ];
  return stages
    .flatMap(([stage, workflowState, count]) =>
      Array.from({ length: count }, () => ({ stage, workflowState })),
    )
    .map(({ stage, workflowState }, index) => {
      const step = index + 1;
      const waits = workflowState === "waiting_on";
      const blocker = { key: "TRL-119", title: "Launch step 19" };
      return workflowStep({
        step,
        stage,
        key: `TRL-${100 + step}`,
        title: `Launch step ${step}`,
        workflowState,
        status:
          workflowState === "done" || workflowState === "in_progress"
            ? workflowState
            : "open",
        ...(waits && {
          waitingOn: "Sam",
          ask: "Choose the launch day",
          waitingSince: "2026-11-10T09:00:00.000Z",
          choices: null,
        }),
        ...(workflowState === "blocked" && {
          dependsOn: [blocker.key],
          blockedBy: [
            {
              ...blocker,
              status: "open",
              product: trail.key,
              inProject: true,
            },
          ],
        }),
        blocks: waits ? ["TRL-129", "TRL-130", "TRL-131"] : [],
      });
    });
}

export function projectDetail(
  overrides: Partial<WebProjectDetailView> = {},
): WebProjectDetailView {
  const row = projectRow();
  return {
    ...row,
    hiddenProducts: false,
    workflow: { counts: row.workflowCounts, steps: launchSteps() },
    progress: {
      itemsInScope: 31,
      itemsDone: 18,
      itemsInProgress: 3,
      itemsOpen: 10,
      itemsTriage: 4,
      itemsCanceled: 2,
      donePercent: 58,
      hoursEstimated: 64.5,
      hoursDone: 40,
      hoursLeft: 24.5,
      hoursDonePercent: 62,
      unfinishedWithoutEstimate: 2,
      target: { date: "2026-12-04", status: "upcoming", daysAway: 6 },
      byProduct: [
        {
          ...docsSite,
          inScope: 8,
          done: 3,
          inProgress: 1,
          open: 4,
          hoursLeft: 9,
          unfinishedWithoutEstimate: 2,
        },
        {
          ...openBot,
          inScope: 5,
          done: 4,
          inProgress: 0,
          open: 1,
          hoursLeft: 1.5,
          unfinishedWithoutEstimate: 0,
        },
        {
          ...trail,
          inScope: 18,
          done: 11,
          inProgress: 2,
          open: 5,
          hoursLeft: 14,
          unfinishedWithoutEstimate: 0,
        },
      ],
    },
    history: [
      { date: "2026-11-24", scope: 27, done: 12 },
      { date: "2026-11-25", scope: 29, done: 14 },
      { date: "2026-11-26", scope: 30, done: 15 },
      { date: "2026-11-27", scope: 31, done: 17 },
      { date: "2026-11-28", scope: 31, done: 18 },
    ],
    ...overrides,
  };
}

/** Team access: one product, Alpha leads, on track. */
export const teamAccessRow = (): WebProjectView =>
  projectRow({
    ...teamAccess,
    goal: "Invite people to the products they should see",
    health: "on_track",
    latestStatusUpdate: statusUpdate({ id: "su-t", author: alpha }),
    lead: alpha,
    targetDate: "2026-11-30",
    products: [trail],
    openCount: 5,
    itemsDone: 6,
    itemsInProgress: 1,
    itemsInScope: 10,
    triageCount: 2,
    workflowCounts: {
      done: 6,
      inProgress: 1,
      ready: 2,
      blocked: 1,
      parked: 0,
      waitingOn: 0,
    },
  });

/** TRL on its own page: a repo, an owner and two projects. */
export function productDetail(
  overrides: Partial<WebProductDetailView> = {},
): WebProductDetailView {
  return {
    ...product({
      repoUrl: "https://github.com/example/trail",
      projectCount: 2,
    }),
    owner: alpha,
    projects: [projectRow(), teamAccessRow()],
    ...overrides,
  };
}

/** A project's items in groups, each group's count its own rows'. */
export function projectItems(
  groups: { product: { key: string; name: string }; items: WebItemRowView[] }[],
): WebProjectItemsView {
  return {
    groups: groups.map((g) => ({ ...g, count: g.items.length })),
    nextCursor: null,
    counts: countsOf(groups.flatMap((g) => g.items)),
    waitingOn: [],
  };
}

const DAY = 86_400_000;

/**
 * An active invite, relative to now: made 20 days ago, ending in 10, three of ten
 * places taken, Iris's key already revoked. Prefixes are made up, never a real token.
 */
export function serverInvite(
  overrides: Partial<ServerInviteView> = {},
): ServerInviteView {
  const now = Date.now();
  // by the calendar, at noon, so a clock change can't make it 9 or 11 days
  const ends = new Date(now);
  ends.setDate(ends.getDate() + 10);
  ends.setHours(12, 0, 0, 0);
  const scope = (products: string[]): ServerInviteView["ceiling"] => ({
    products,
    projects: [],
    actions: ["read", "comments"],
    messaging: { mode: "reply_only", peers: "scoped", bots: [] },
  });
  return {
    id: "invite-one",
    name: "Better Giving server",
    tokenPrefix: "0a1b2c3d",
    ceiling: scope(["TRL", "KRU"]),
    maxBots: 10,
    joinedCount: 3,
    expiresAt: ends.toISOString(),
    revokedAt: null,
    keysRevokedAt: null,
    createdAt: new Date(now - 20 * DAY).toISOString(),
    state: "active",
    bots: [
      {
        actorId: "hazel",
        name: "Hazel",
        title: "Ops",
        photoUrl: photoUrlFor("hazel", "aa"),
        keyPrefix: "1111aaaa",
        joinedAt: new Date(now - 19 * DAY).toISOString(),
        revokedAt: null,
        scope: scope(["TRL", "KRU"]),
      },
      {
        actorId: "ada",
        name: "Ada",
        title: "Finance",
        photoUrl: null,
        keyPrefix: "2222bbbb",
        joinedAt: new Date(now - 18 * DAY).toISOString(),
        revokedAt: null,
        scope: scope(["TRL"]),
      },
      {
        actorId: "iris",
        name: "Iris",
        title: null,
        photoUrl: null,
        keyPrefix: "3333cccc",
        joinedAt: new Date(now - 16 * DAY).toISOString(),
        revokedAt: new Date(now - 6 * DAY).toISOString(),
        scope: scope([]),
      },
    ],
    ...overrides,
  };
}

/** Alpha, a Scoped bot that owns trail, as a row on the Bots tab. */
export function botRow(overrides: Partial<WebBotRowView> = {}): WebBotRowView {
  return {
    bot: alpha,
    level: "scoped",
    allProducts: false,
    products: [{ ...trail, kind: "product", owned: true }],
    allProjects: false,
    projects: [],
    productProjects: [],
    lastActiveAt: "2026-11-11T09:00:00.000Z",
    worksWith: { total: 1, top: ["Beta"] },
    ...overrides,
  };
}

/** Alpha's own page: one live key, every action but admin, and no other bot yet. */
export function botPage(
  overrides: Partial<WebBotPageView> = {},
): WebBotPageView {
  const { worksWith: _, ...reach } = botRow();
  return {
    ...reach,
    liveKeys: 1,
    actions: ["read", "issues", "comments", "status_updates"],
    messaging: { mode: "send", allBots: true, bots: [] },
    wakes: true,
    handler: "Maya Chen",
    worksWith: [],
    ...overrides,
  };
}

/** Beta's contact with the page's bot: 11 messages, 2 items and 3 comments. */
export function botContact(
  overrides: Partial<WebBotContactView> = {},
): WebBotContactView {
  return {
    bot: beta,
    messages: 11,
    items: 2,
    comments: 3,
    total: 16,
    lastAt: "2026-11-11T09:00:00.000Z",
    ...overrides,
  };
}

/** Nothing finished or started since a mark that every fixture's ask came before. */
export const sinceLastVisitView = (
  over: Partial<WebSinceLastVisitView> = {},
): WebSinceLastVisitView => ({
  seenAt: "2026-11-10T23:10:00.000Z",
  askedAfter: "2100-01-01T00:00:00.000Z",
  seq: 40,
  finished: 0,
  started: 0,
  groups: [],
  ...over,
});

export const nothingSince: SinceLastVisit = {
  view: sinceLastVisitView(),
  markSeen: { run: () => {}, pending: false, error: null, done: false },
};

/** No answer sent yet, and nowhere to send one. */
export const noAnswers: Answers = {
  send: () => {},
  outcomes: [],
  settled: null,
  drafts: new Map(),
  onDraft: () => {},
};
