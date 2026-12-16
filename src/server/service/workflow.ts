import { and, asc, eq, inArray, ne, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type ActorKind,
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
};

export type DependencyRef = {
  key: string;
  title: string;
  type: IssueType;
  status: IssueStatus;
  product: string;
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
export const isBlockingStatus = (status: IssueStatus): boolean =>
  status === "triage" || status === "open" || status === "in_progress";

export const emptyWorkflowCounts = (): WorkflowCounts => ({
  done: 0,
  inProgress: 0,
  ready: 0,
  blocked: 0,
  waitingOn: 0,
});

/**
 * Derives an item's live workflow state from its status, human wait, and
 * unfinished blocker count. Notes are not executable work and return `null`.
 * Across in-scope items (`open`, `in_progress`, `done`), the five active states
 * form an exact partition (`done + inProgress + ready + blocked + waitingOn === inScope`).
 */
export function deriveWorkflowState(input: {
  type: IssueType;
  status: IssueStatus;
  waitingOn: string | null;
  unfinishedBlockerCount: number;
}): ItemWorkflowState | null {
  if (input.type === "note") return null;
  if (input.status === "done") return "done";
  if (input.status === "canceled") return "canceled";
  if (input.status === "triage") return "triage";
  if (input.waitingOn !== null) return "waiting_on";
  if (input.unfinishedBlockerCount > 0) return "blocked";
  if (input.status === "in_progress") return "in_progress";
  return "ready";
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
          // reconstruct path: issueId -> ... -> node -> issueId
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
 * Builds a project's live workflow counts and topologically ordered execution
 * steps from its visible in-scope items and all dependency edges touching them.
 * Intra-project dependencies drive `stage` (parallel wave) and topological `step`
 * order, with `project_item.position` (then join order) breaking ties.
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

  // Kahn's topological sort with deterministic position/join-order tie-breaking
  const inDegree = new Map<string, number>();
  const ready: WorkflowNodeInput[] = [];
  for (const n of nodes) {
    const deg = intraPrereqs.get(n.id)?.length ?? 0;
    inDegree.set(n.id, deg);
    if (deg === 0) ready.push(n);
  }
  ready.sort(compareOrder);

  const ordered: WorkflowNodeInput[] = [];
  const stageOf = new Map<string, number>();

  while (ready.length > 0) {
    const cur = ready.shift() as WorkflowNodeInput;
    ordered.push(cur);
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
        if (nextNode) {
          ready.push(nextNode);
          ready.sort(compareOrder);
        }
      }
    }
  }

  // Defensive fallback if an external DB edit ever created a cycle: append remaining in order
  if (ordered.length < nodes.length) {
    const placed = new Set(ordered.map((n) => n.id));
    const rest = nodes.filter((n) => !placed.has(n.id)).sort(compareOrder);
    for (const n of rest) {
      ordered.push(n);
      stageOf.set(n.id, 1);
    }
  }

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
      unfinishedBlockerCount: unfinished.length,
    }) as ActiveWorkflowState;

    if (workflowState === "done") counts.done += 1;
    else if (workflowState === "in_progress") counts.inProgress += 1;
    else if (workflowState === "ready") counts.ready += 1;
    else if (workflowState === "blocked") counts.blocked += 1;
    else counts.waitingOn += 1;

    return {
      step: index + 1,
      stage: stageOf.get(n.id) ?? 1,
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
      dependsOn,
      blockedBy,
      hiddenBlockers,
      blocks,
    };
  });

  return { counts, steps };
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
  const activeIds = [
    ...new Set(
      rows
        .filter((r) => r.status !== "done" && r.waitingOn === null)
        .map((r) => r.issueId),
    ),
  ];
  const blockedIds = new Set<string>();
  if (activeIds.length > 0) {
    for (const b of db
      .select({ issueId: issueDependency.issueId })
      .from(issueDependency)
      .innerJoin(issue, eq(issue.id, issueDependency.dependsOnId))
      .where(
        and(
          inArray(issueDependency.issueId, activeIds),
          inArray(issue.status, ["triage", "open", "in_progress"]),
        ),
      )
      .all()) {
      blockedIds.add(b.issueId);
    }
  }

  for (const r of rows) {
    const counts = result.get(r.projectId) ?? emptyWorkflowCounts();
    const state = deriveWorkflowState({
      type: r.type,
      status: r.status,
      waitingOn: r.waitingOn,
      unfinishedBlockerCount: blockedIds.has(r.issueId) ? 1 : 0,
    });
    if (state === "done") counts.done += 1;
    else if (state === "in_progress") counts.inProgress += 1;
    else if (state === "ready") counts.ready += 1;
    else if (state === "blocked") counts.blocked += 1;
    else if (state === "waiting_on") counts.waitingOn += 1;
    result.set(r.projectId, counts);
  }
  return result;
}

/** Loads all dependency edges whose `issueId` is in `issueIds`, with prerequisite metadata. */
export function loadDependencyEdges(
  db: Tx | Db,
  issueIds: readonly string[],
  reachableIds: Set<string> | null,
): WorkflowEdgeInput[] {
  if (issueIds.length === 0) return [];
  return db
    .select({
      issueId: issueDependency.issueId,
      dependsOnId: issueDependency.dependsOnId,
      number: issue.number,
      title: issue.title,
      status: issue.status,
      product: product.key,
    })
    .from(issueDependency)
    .innerJoin(issue, eq(issue.id, issueDependency.dependsOnId))
    .innerJoin(product, eq(product.id, issue.productId))
    .where(inArray(issueDependency.issueId, [...issueIds]))
    .orderBy(asc(product.key), asc(issue.number))
    .all()
    .map((r) => ({
      issueId: r.issueId,
      dependsOnId: r.dependsOnId,
      key: `${r.product}-${r.number}`,
      title: r.title,
      status: r.status,
      product: r.product,
      reachable: reachableIds === null || reachableIds.has(r.dependsOnId),
    }));
}
