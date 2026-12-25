import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type ActorKind,
  actor,
  type IssueStatus,
  type IssueType,
  issue,
  issueDependency,
  product,
  projectItem,
} from "../db/schema.js";
import type { Tx } from "./tx.js";

/** Maximum number of explicit prerequisites (`dependsOn`) an item may declare. */
export const ITEM_DEPENDENCIES_MAX = 50;

/** Maximum number of items named in one `order_project_items` call. */
export const PROJECT_ORDER_MAX = 200;

/** Workflow states that partition in-scope project work (`open`, `in_progress`, `done`). */
export const activeWorkflowStates = [
  "done",
  "in_progress",
  "ready",
  "blocked",
  "waiting_on",
  "parked",
] as const;
export type ActiveWorkflowState = (typeof activeWorkflowStates)[number];

/** Derived workflow state on any non-note item (`null` on a note). */
export const itemWorkflowStates = [
  ...activeWorkflowStates,
  "triage",
  "canceled",
] as const;
export type ItemWorkflowState = (typeof itemWorkflowStates)[number];

export type WorkflowCounts = {
  done: number;
  inProgress: number;
  ready: number;
  blocked: number;
  waitingOn: number;
  parked: number;
};

export type DependencyRef = {
  key: string;
  title: string;
  type: IssueType;
  status: IssueStatus;
  product: string;
  workflowState: ItemWorkflowState;
};

/** An item's dependencies as a caller sees them, unreached prerequisites only counted. */
export type ItemDependencies = {
  dependsOn: DependencyRef[];
  blockedBy: DependencyRef[];
  blocks: DependencyRef[];
  hiddenBlockers: number;
};

export type WorkflowBlockerRef = {
  key: string;
  title: string;
  status: IssueStatus;
  product: string;
  inProject: boolean;
};

export type WorkflowActorRef = {
  id: string;
  name: string;
  kind: ActorKind;
};

export type ProjectWorkflowStep = {
  step: number;
  stage: number;
  position: number | null;
  key: string;
  title: string;
  type: "issue" | "todo";
  product: string;
  status: "open" | "in_progress" | "done";
  workflowState: ActiveWorkflowState;
  priority: number;
  estimate: number | null;
  assignee: WorkflowActorRef | null;
  waitingOn: string | null;
  ask: string | null;
  waitingSince: string | null;
  choices: string[] | null;
  parkedUntil: string | null;
  parkedReason: string | null;
  dependsOn: string[];
  blockedBy: WorkflowBlockerRef[];
  hiddenBlockers: number;
  blocks: string[];
};

export type ProjectWorkflow = {
  counts: WorkflowCounts;
  steps: ProjectWorkflowStep[];
};

/** Statuses that still block downstream items (`done` and `canceled` satisfy prerequisites). */
const blockingStatuses: readonly IssueStatus[] = [
  "triage",
  "open",
  "in_progress",
];
const isBlockingStatus = (status: IssueStatus): boolean =>
  blockingStatuses.includes(status);

export const noDependencies = (): ItemDependencies => ({
  dependsOn: [],
  blockedBy: [],
  blocks: [],
  hiddenBlockers: 0,
});

export const emptyWorkflowCounts = (): WorkflowCounts => ({
  done: 0,
  inProgress: 0,
  ready: 0,
  blocked: 0,
  waitingOn: 0,
  parked: 0,
});

/**
 * Derives an item's live workflow state from its status, human wait, parked
 * date and unfinished blocker count. Notes are not executable work and return
 * `null`. Across in-scope items (`open`, `in_progress`, `done`), the six active
 * states form an exact partition
 * (`done + inProgress + ready + blocked + waitingOn + parked === inScope`).
 */
export function deriveWorkflowState(input: {
  type: IssueType;
  status: IssueStatus;
  waitingOn: string | null;
  parkedUntil: Date | null;
  unfinishedBlockerCount: number;
}): ItemWorkflowState | null {
  if (input.type === "note") return null;
  if (input.status === "done") return "done";
  if (input.status === "canceled") return "canceled";
  if (input.status === "triage") return "triage";
  if (input.waitingOn !== null) return "waiting_on";
  if (input.parkedUntil !== null) return "parked";
  if (input.unfinishedBlockerCount > 0) return "blocked";
  if (input.status === "in_progress") return "in_progress";
  return "ready";
}

const hasUnfinishedBlocker = sql`exists (select 1 from ${issueDependency} d join ${issue} prereq on prereq.id = d.depends_on_id where d.issue_id = ${issue.id} and prereq.status in ('triage', 'open', 'in_progress'))`;

/** `deriveWorkflowState` giving `state`, as a condition on `issue` for a query that lists no notes. */
export function workflowStateIs(state: ActiveWorkflowState): SQL {
  switch (state) {
    case "done":
      return eq(issue.status, "done");
    case "waiting_on":
      return and(
        inArray(issue.status, ["open", "in_progress"]),
        isNotNull(issue.waitingOn),
      ) as SQL;
    case "parked":
      return and(
        inArray(issue.status, ["open", "in_progress"]),
        isNull(issue.waitingOn),
        isNotNull(issue.parkedUntil),
      ) as SQL;
    case "blocked":
      return and(
        inArray(issue.status, ["open", "in_progress"]),
        isNull(issue.waitingOn),
        isNull(issue.parkedUntil),
        hasUnfinishedBlocker,
      ) as SQL;
    case "in_progress":
      return and(
        eq(issue.status, "in_progress"),
        isNull(issue.waitingOn),
        isNull(issue.parkedUntil),
        sql`not (${hasUnfinishedBlocker})`,
      ) as SQL;
    case "ready":
      return and(
        eq(issue.status, "open"),
        isNull(issue.waitingOn),
        isNull(issue.parkedUntil),
        sql`not (${hasUnfinishedBlocker})`,
      ) as SQL;
  }
}

/**
 * Checks whether adding `issueId -> dependsOnId` for every id in `candidateDeps`
 * would introduce a directed cycle in the `depends_on` graph. Returns the shortest
 * cycle path `[issueId, ..., issueId]` if one exists, or `null` when acyclic.
 */
export function findDependencyCycle(
  issueId: string,
  candidateDeps: readonly string[],
  prerequisitesOf: (ids: readonly string[]) => Map<string, string[]>,
): string[] | null {
  if (candidateDeps.length === 0) return null;
  for (const dep of candidateDeps) {
    if (dep === issueId) return [issueId, issueId];
  }
  const parent = new Map<string, string>();
  let frontier: string[] = [];
  for (const dep of candidateDeps) {
    if (!parent.has(dep)) {
      parent.set(dep, issueId);
      frontier.push(dep);
    }
  }
  while (frontier.length > 0) {
    const edges = prerequisitesOf(frontier);
    const next: string[] = [];
    for (const node of frontier) {
      for (const prereq of edges.get(node) ?? []) {
        if (prereq === issueId) {
          const chain: string[] = [issueId];
          let cur: string | undefined = node;
          while (cur !== undefined && cur !== issueId) {
            chain.push(cur);
            cur = parent.get(cur);
          }
          chain.push(issueId);
          return chain.reverse();
        }
        if (!parent.has(prereq)) {
          parent.set(prereq, node);
          next.push(prereq);
        }
      }
    }
    frontier = next;
  }
  return null;
}

/** An in-scope project item as the workflow builder reads it. */
export type WorkflowNodeInput = {
  id: string;
  key: string;
  title: string;
  type: "issue" | "todo";
  product: string;
  status: "open" | "in_progress" | "done";
  priority: number;
  estimate: number | null;
  assignee: WorkflowActorRef | null;
  waitingOn: string | null;
  ask: string | null;
  waitingSince: Date | null;
  choices: string[] | null;
  parkedUntil: Date | null;
  parkedReason: string | null;
  position: number | null;
  joinedAt: Date;
};

/** One directed dependency edge `issueId -> prereq` as the workflow builder reads it. */
export type WorkflowEdgeInput = {
  issueId: string;
  dependsOnId: string;
  key: string;
  title: string;
  status: IssueStatus;
  product: string;
  reachable: boolean;
};

const compareOrder = (
  a: Pick<WorkflowNodeInput, "position" | "joinedAt" | "id">,
  b: Pick<WorkflowNodeInput, "position" | "joinedAt" | "id">,
): number => {
  const pa = a.position ?? Number.POSITIVE_INFINITY;
  const pb = b.position ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return pa - pb;
  const ta = a.joinedAt.getTime();
  const tb = b.joinedAt.getTime();
  if (ta !== tb) return ta - tb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/**
 * Builds a project's live workflow counts and execution steps from its visible
 * in-scope items and the edges to all their prerequisites, in the project or
 * not. Intra-project dependencies drive `stage` (parallel wave); steps are
 * numbered by stage, then `project_item.position`, then join order, so numbers
 * run unbroken through the stages.
 */
export function buildProjectWorkflow(
  nodes: readonly WorkflowNodeInput[],
  edges: readonly WorkflowEdgeInput[],
): ProjectWorkflow {
  const counts = emptyWorkflowCounts();
  if (nodes.length === 0) return { counts, steps: [] };

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const allEdgesByIssue = new Map<string, WorkflowEdgeInput[]>();
  const intraPrereqs = new Map<string, string[]>();
  const intraDownstream = new Map<string, string[]>();

  for (const n of nodes) {
    allEdgesByIssue.set(n.id, []);
    intraPrereqs.set(n.id, []);
    intraDownstream.set(n.id, []);
  }

  for (const edge of edges) {
    if (!byId.has(edge.issueId)) continue;
    allEdgesByIssue.get(edge.issueId)?.push(edge);
    if (byId.has(edge.dependsOnId)) {
      intraPrereqs.get(edge.issueId)?.push(edge.dependsOnId);
      intraDownstream.get(edge.dependsOnId)?.push(edge.issueId);
    }
  }

  // Kahn's topological sort: an item's stage needs all its prerequisites' stages first
  const inDegree = new Map<string, number>();
  const ready: WorkflowNodeInput[] = [];
  for (const n of nodes) {
    const deg = intraPrereqs.get(n.id)?.length ?? 0;
    inDegree.set(n.id, deg);
    if (deg === 0) ready.push(n);
  }

  const stageOf = new Map<string, number>();

  while (ready.length > 0) {
    const cur = ready.shift() as WorkflowNodeInput;
    const prereqs = intraPrereqs.get(cur.id) ?? [];
    const stage =
      prereqs.length === 0
        ? 1
        : 1 + Math.max(...prereqs.map((pid) => stageOf.get(pid) ?? 1));
    stageOf.set(cur.id, stage);

    for (const nextId of intraDownstream.get(cur.id) ?? []) {
      const rem = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, rem);
      if (rem === 0) {
        const nextNode = byId.get(nextId);
        if (nextNode) ready.push(nextNode);
      }
    }
  }

  // an item in a cycle, which only a hand edit of the database could make, is
  // never placed: it shows in stage 1 rather than not at all
  const stageAt = (n: WorkflowNodeInput) => stageOf.get(n.id) ?? 1;
  const ordered = [...nodes].sort(
    (a, b) => stageAt(a) - stageAt(b) || compareOrder(a, b),
  );

  const steps: ProjectWorkflowStep[] = ordered.map((n, index) => {
    const nodeEdges = allEdgesByIssue.get(n.id) ?? [];
    const unfinished = nodeEdges.filter((e) => isBlockingStatus(e.status));
    const hiddenBlockers = unfinished.filter((e) => !e.reachable).length;
    const blockedBy: WorkflowBlockerRef[] = unfinished
      .filter((e) => e.reachable)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((e) => ({
        key: e.key,
        title: e.title,
        status: e.status,
        product: e.product,
        inProject: byId.has(e.dependsOnId),
      }));

    const dependsOn = (intraPrereqs.get(n.id) ?? [])
      .map((pid) => byId.get(pid)?.key)
      .filter((k): k is string => k !== undefined)
      .sort();

    const blocks = (intraDownstream.get(n.id) ?? [])
      .map((cid) => byId.get(cid)?.key)
      .filter((k): k is string => k !== undefined)
      .sort();

    const workflowState = deriveWorkflowState({
      type: n.type,
      status: n.status,
      waitingOn: n.waitingOn,
      parkedUntil: n.parkedUntil,
      unfinishedBlockerCount: unfinished.length,
    }) as ActiveWorkflowState;

    if (workflowState === "done") counts.done += 1;
    else if (workflowState === "in_progress") counts.inProgress += 1;
    else if (workflowState === "ready") counts.ready += 1;
    else if (workflowState === "blocked") counts.blocked += 1;
    else if (workflowState === "parked") counts.parked += 1;
    else counts.waitingOn += 1;

    return {
      step: index + 1,
      stage: stageAt(n),
      position: n.position,
      key: n.key,
      title: n.title,
      type: n.type,
      product: n.product,
      status: n.status,
      workflowState,
      priority: n.priority,
      estimate: n.estimate,
      assignee: n.assignee,
      waitingOn: n.waitingOn,
      ask: n.ask,
      waitingSince: n.waitingSince?.toISOString() ?? null,
      choices: n.choices,
      parkedUntil: n.parkedUntil?.toISOString() ?? null,
      parkedReason: n.parkedReason,
      dependsOn,
      blockedBy,
      hiddenBlockers,
      blocks,
    };
  });

  return { counts, steps };
}

/**
 * The ids of these items with an unfinished prerequisite, whether or not the
 * caller sees it, in one query. An item whose status, wait or parked date
 * decides its workflow state alone is left out.
 */
export function blockedAmong(
  db: Tx | Db,
  items: readonly {
    id: string;
    status: IssueStatus;
    waitingOn: string | null;
    parkedUntil: Date | null;
  }[],
): Set<string> {
  const ids = new Set(
    items
      .filter(
        (i) =>
          (i.status === "open" || i.status === "in_progress") &&
          i.waitingOn === null &&
          i.parkedUntil === null,
      )
      .map((i) => i.id),
  );
  if (ids.size === 0) return ids;
  return new Set(
    db
      .select({ id: issueDependency.issueId })
      .from(issueDependency)
      .innerJoin(issue, eq(issue.id, issueDependency.dependsOnId))
      .where(
        and(
          inArray(issueDependency.issueId, [...ids]),
          inArray(issue.status, [...blockingStatuses]),
        ),
      )
      .all()
      .map((r) => r.id),
  );
}

/**
 * Computes `WorkflowCounts` for multiple projects in two queries (one for in-scope
 * items, one for their unfinished blockers), respecting caller visibility `reached`
 * on project items while counting all unfinished prerequisites (even hidden ones).
 */
export function projectWorkflowCounts(
  db: Tx | Db,
  projectIds: readonly string[],
  reached: SQL | undefined,
): Map<string, WorkflowCounts> {
  const result = new Map<string, WorkflowCounts>();
  if (projectIds.length === 0) return result;
  const rows = db
    .select({
      projectId: projectItem.projectId,
      issueId: issue.id,
      type: issue.type,
      status: issue.status,
      waitingOn: issue.waitingOn,
      parkedUntil: issue.parkedUntil,
    })
    .from(projectItem)
    .innerJoin(issue, eq(issue.id, projectItem.issueId))
    .where(
      and(
        inArray(projectItem.projectId, [...projectIds]),
        ne(issue.type, "note"),
        inArray(issue.status, ["open", "in_progress", "done"]),
        reached,
      ),
    )
    .all();

  if (rows.length === 0) return result;
  const blockedIds = blockedAmong(
    db,
    rows.map((r) => ({ ...r, id: r.issueId })),
  );

  for (const r of rows) {
    const counts = result.get(r.projectId) ?? emptyWorkflowCounts();
    const state = deriveWorkflowState({
      type: r.type,
      status: r.status,
      waitingOn: r.waitingOn,
      parkedUntil: r.parkedUntil,
      unfinishedBlockerCount: blockedIds.has(r.issueId) ? 1 : 0,
    });
    if (state === "done") counts.done += 1;
    else if (state === "in_progress") counts.inProgress += 1;
    else if (state === "ready") counts.ready += 1;
    else if (state === "blocked") counts.blocked += 1;
    else if (state === "waiting_on") counts.waitingOn += 1;
    else if (state === "parked") counts.parked += 1;
    result.set(r.projectId, counts);
  }
  return result;
}

/** An item at the other end of a dependency, as its ref is made from it. */
const refColumns = {
  number: issue.number,
  title: issue.title,
  type: issue.type,
  status: issue.status,
  waitingOn: issue.waitingOn,
  parkedUntil: issue.parkedUntil,
  product: product.key,
};

/**
 * All dependency edges whose `issueId` is in `issueIds`, in key order of the
 * prerequisite, each telling whether `reached`, a condition on `issue`, holds
 * for the prerequisite.
 */
const dependencyEdges = (
  db: Tx | Db,
  issueIds: readonly string[],
  reached: SQL | undefined,
) =>
  db
    .select({
      issueId: issueDependency.issueId,
      dependsOnId: issueDependency.dependsOnId,
      ...refColumns,
      reachable: sql`${reached ?? sql`1`}`.mapWith(Boolean),
    })
    .from(issueDependency)
    .innerJoin(issue, eq(issue.id, issueDependency.dependsOnId))
    .innerJoin(product, eq(product.id, issue.productId))
    .where(inArray(issueDependency.issueId, [...issueIds]))
    .orderBy(asc(product.key), asc(issue.number))
    .all()
    .map((r) => ({ ...r, key: `${r.product}-${r.number}` }));

/**
 * The dependencies of these items, none of them a note, by item id, in a fixed
 * number of queries. Only items meeting `reached`, a condition on `issue`, are
 * named; an unfinished prerequisite that doesn't is counted in `hiddenBlockers`.
 */
export function dependenciesOf(
  db: Tx | Db,
  itemIds: readonly string[],
  reached: SQL | undefined,
): Map<string, ItemDependencies> {
  const out = new Map(itemIds.map((id) => [id, noDependencies()]));
  if (itemIds.length === 0) return out;
  const prerequisites = dependencyEdges(db, itemIds, reached);
  const dependents = db
    .select({
      issueId: issueDependency.issueId,
      dependsOnId: issueDependency.dependsOnId,
      ...refColumns,
    })
    .from(issueDependency)
    .innerJoin(issue, eq(issue.id, issueDependency.issueId))
    .innerJoin(product, eq(product.id, issue.productId))
    .where(and(inArray(issueDependency.dependsOnId, [...itemIds]), reached))
    .orderBy(asc(product.key), asc(issue.number))
    .all()
    .map((r) => ({ ...r, key: `${r.product}-${r.number}` }));
  const blocked = blockedAmong(db, [
    ...prerequisites
      .filter((r) => r.reachable)
      .map((r) => ({ ...r, id: r.dependsOnId })),
    ...dependents.map((r) => ({ ...r, id: r.issueId })),
  ]);
  const refOf = (
    id: string,
    r: (typeof dependents)[number],
  ): DependencyRef => ({
    key: r.key,
    title: r.title,
    type: r.type,
    status: r.status,
    product: r.product,
    // null on a note alone, which no dependency joins
    workflowState: deriveWorkflowState({
      type: r.type,
      status: r.status,
      waitingOn: r.waitingOn,
      parkedUntil: r.parkedUntil,
      unfinishedBlockerCount: blocked.has(id) ? 1 : 0,
    }) as ItemWorkflowState,
  });
  for (const r of prerequisites) {
    const entry = out.get(r.issueId) as ItemDependencies;
    const blocking = isBlockingStatus(r.status);
    if (!r.reachable) {
      if (blocking) entry.hiddenBlockers += 1;
      continue;
    }
    const ref = refOf(r.dependsOnId, r);
    entry.dependsOn.push(ref);
    if (blocking) entry.blockedBy.push(ref);
  }
  for (const r of dependents) {
    out.get(r.dependsOnId)?.blocks.push(refOf(r.issueId, r));
  }
  return out;
}

/** The project's live workflow over its items meeting `reached`, a condition on `issue`. */
export function projectWorkflow(
  db: Tx | Db,
  projectId: string,
  reached: SQL | undefined,
): ProjectWorkflow {
  const nodes = db
    .select({
      id: issue.id,
      number: issue.number,
      title: issue.title,
      type: issue.type,
      product: product.key,
      status: issue.status,
      priority: issue.priority,
      estimate: issue.estimate,
      assignee: { id: actor.id, name: actor.displayName, kind: actor.kind },
      waitingOn: issue.waitingOn,
      ask: issue.ask,
      waitingSince: issue.waitingSince,
      choices: issue.choices,
      parkedUntil: issue.parkedUntil,
      parkedReason: issue.parkedReason,
      position: projectItem.position,
      joinedAt: projectItem.createdAt,
    })
    .from(projectItem)
    .innerJoin(issue, eq(issue.id, projectItem.issueId))
    .innerJoin(product, eq(product.id, issue.productId))
    .leftJoin(actor, eq(actor.id, issue.assigneeId))
    .where(
      and(
        eq(projectItem.projectId, projectId),
        ne(issue.type, "note"),
        inArray(issue.status, ["open", "in_progress", "done"]),
        reached,
      ),
    )
    .all()
    .map((r) => ({
      ...r,
      key: `${r.product}-${r.number}`,
      type: r.type as WorkflowNodeInput["type"],
      status: r.status as WorkflowNodeInput["status"],
    }));
  return buildProjectWorkflow(
    nodes,
    nodes.length === 0
      ? []
      : dependencyEdges(
          db,
          nodes.map((n) => n.id),
          reached,
        ),
  );
}
