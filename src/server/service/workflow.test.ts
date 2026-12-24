import { describe, expect, test } from "vitest";
import {
  buildProjectWorkflow,
  deriveWorkflowState,
  findDependencyCycle,
  type WorkflowEdgeInput,
  type WorkflowNodeInput,
} from "./workflow.js";

describe("deriveWorkflowState", () => {
  test("returns null for notes regardless of status", () => {
    expect(
      deriveWorkflowState({
        type: "note",
        status: "current",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 0,
      }),
    ).toBeNull();
    expect(
      deriveWorkflowState({
        type: "note",
        status: "archived",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 2,
      }),
    ).toBeNull();
  });

  test("maps terminal and triage statuses directly", () => {
    expect(
      deriveWorkflowState({
        type: "todo",
        status: "done",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 1,
      }),
    ).toBe("done");
    expect(
      deriveWorkflowState({
        type: "issue",
        status: "canceled",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 1,
      }),
    ).toBe("canceled");
    expect(
      deriveWorkflowState({
        type: "issue",
        status: "triage",
        waitingOn: "Justin",
        parkedUntil: null,
        unfinishedBlockerCount: 1,
      }),
    ).toBe("triage");
  });

  test("prioritizes waiting_on over blocked and in_progress, and blocked over ready/in_progress", () => {
    expect(
      deriveWorkflowState({
        type: "todo",
        status: "in_progress",
        waitingOn: "Justin",
        parkedUntil: null,
        unfinishedBlockerCount: 1,
      }),
    ).toBe("waiting_on");
    expect(
      deriveWorkflowState({
        type: "todo",
        status: "open",
        waitingOn: "Justin",
        parkedUntil: null,
        unfinishedBlockerCount: 0,
      }),
    ).toBe("waiting_on");
    expect(
      deriveWorkflowState({
        type: "todo",
        status: "open",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 1,
      }),
    ).toBe("blocked");
    expect(
      deriveWorkflowState({
        type: "todo",
        status: "in_progress",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 1,
      }),
    ).toBe("blocked");
    expect(
      deriveWorkflowState({
        type: "todo",
        status: "in_progress",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 0,
      }),
    ).toBe("in_progress");
    expect(
      deriveWorkflowState({
        type: "todo",
        status: "open",
        waitingOn: null,
        parkedUntil: null,
        unfinishedBlockerCount: 0,
      }),
    ).toBe("ready");
  });

  test("puts parked after waiting_on, and before blocked, in_progress and ready", () => {
    const parked = {
      type: "todo",
      status: "open",
      waitingOn: null,
      parkedUntil: new Date("2026-12-26T09:00:00.000Z"),
      unfinishedBlockerCount: 0,
    } as const;
    expect(deriveWorkflowState(parked)).toBe("parked");
    expect(deriveWorkflowState({ ...parked, unfinishedBlockerCount: 1 })).toBe(
      "parked",
    );
    expect(deriveWorkflowState({ ...parked, status: "in_progress" })).toBe(
      "parked",
    );
    expect(deriveWorkflowState({ ...parked, waitingOn: "Justin" })).toBe(
      "waiting_on",
    );
  });
});

describe("findDependencyCycle", () => {
  const graphOf = (edges: [string, string][]) => (ids: readonly string[]) => {
    const set = new Set(ids);
    const map = new Map<string, string[]>();
    for (const [from, to] of edges) {
      if (!set.has(from)) continue;
      map.set(from, [...(map.get(from) ?? []), to]);
    }
    return map;
  };

  test("catches self-dependency, 2-cycle, and 4-node transitive cycle", () => {
    expect(findDependencyCycle("a", ["a"], graphOf([]))).toEqual(["a", "a"]);
    expect(findDependencyCycle("a", ["b"], graphOf([["b", "a"]]))).toEqual([
      "a",
      "b",
      "a",
    ]);
    expect(
      findDependencyCycle(
        "a",
        ["b"],
        graphOf([
          ["b", "c"],
          ["c", "d"],
          ["d", "a"],
        ]),
      ),
    ).toEqual(["a", "b", "c", "d", "a"]);
  });

  test("allows a diamond DAG with no cycles", () => {
    expect(
      findDependencyCycle(
        "d",
        ["b", "c"],
        graphOf([
          ["b", "a"],
          ["c", "a"],
        ]),
      ),
    ).toBeNull();
  });
});

describe("buildProjectWorkflow", () => {
  const node = (
    id: string,
    overrides: Partial<WorkflowNodeInput> = {},
  ): WorkflowNodeInput => ({
    id,
    key: `TRL-${id}`,
    title: `Step ${id}`,
    type: "todo",
    product: "TRL",
    status: "open",
    priority: 0,
    estimate: null,
    assignee: null,
    waitingOn: null,
    ask: null,
    waitingSince: null,
    choices: null,
    parkedUntil: null,
    parkedReason: null,
    position: Number(id),
    joinedAt: new Date(1000 * Number(id)),
    ...overrides,
  });

  test("numbers a diamond's steps by stage then position, unbroken through the stages, and counts all five states", () => {
    // 1 (done) -> 2 (in_progress) and 3 (ready) -> 4 (blocked by 2 & 3)
    // 5 (waiting_on, independent in stage 1)
    const nodes = [
      node("4", { position: 1, status: "open" }),
      node("3", { position: 3, status: "open" }),
      node("2", { position: 2, status: "in_progress" }),
      node("1", { position: 4, status: "done" }),
      node("5", {
        position: 5,
        status: "open",
        waitingOn: "Justin",
        ask: "Approve canvas",
        waitingSince: new Date("2026-12-16T00:00:00Z"),
      }),
    ];
    const edges: WorkflowEdgeInput[] = [
      {
        issueId: "2",
        dependsOnId: "1",
        key: "TRL-1",
        title: "Step 1",
        status: "done",
        product: "TRL",
        reachable: true,
      },
      {
        issueId: "3",
        dependsOnId: "1",
        key: "TRL-1",
        title: "Step 1",
        status: "done",
        product: "TRL",
        reachable: true,
      },
      {
        issueId: "4",
        dependsOnId: "2",
        key: "TRL-2",
        title: "Step 2",
        status: "in_progress",
        product: "TRL",
        reachable: true,
      },
      {
        issueId: "4",
        dependsOnId: "3",
        key: "TRL-3",
        title: "Step 3",
        status: "open",
        product: "TRL",
        reachable: true,
      },
    ];

    const wf = buildProjectWorkflow(nodes, edges);
    expect(wf.counts).toEqual({
      done: 1,
      inProgress: 1,
      ready: 1,
      blocked: 1,
      parked: 0,
      waitingOn: 1,
    });
    expect(
      wf.steps.map((s) => ({
        step: s.step,
        stage: s.stage,
        key: s.key,
        state: s.workflowState,
      })),
    ).toEqual([
      { step: 1, stage: 1, key: "TRL-1", state: "done" },
      { step: 2, stage: 1, key: "TRL-5", state: "waiting_on" },
      { step: 3, stage: 2, key: "TRL-2", state: "in_progress" },
      { step: 4, stage: 2, key: "TRL-3", state: "ready" },
      { step: 5, stage: 3, key: "TRL-4", state: "blocked" },
    ]);
    expect(wf.steps[0]?.blocks).toEqual(["TRL-2", "TRL-3"]);
    expect(wf.steps[4]?.dependsOn).toEqual(["TRL-2", "TRL-3"]);
    expect(wf.steps[4]?.blockedBy).toEqual([
      {
        key: "TRL-2",
        title: "Step 2",
        status: "in_progress",
        product: "TRL",
        inProject: true,
      },
      {
        key: "TRL-3",
        title: "Step 3",
        status: "open",
        product: "TRL",
        inProject: true,
      },
    ]);
  });

  test("handles external blockers, hidden-product blockers, and canceled prerequisites", () => {
    const nodes = [
      node("1", { position: 1, status: "open" }),
      node("2", { position: 2, status: "open" }),
    ];
    const edges: WorkflowEdgeInput[] = [
      // external open blocker (reachable)
      {
        issueId: "1",
        dependsOnId: "ext1",
        key: "BGP-9",
        title: "Ship API",
        status: "open",
        product: "BGP",
        reachable: true,
      },
      // hidden-product open blocker (unreachable)
      {
        issueId: "1",
        dependsOnId: "sec1",
        key: "SEC-1",
        title: "Secret item",
        status: "in_progress",
        product: "SEC",
        reachable: false,
      },
      // canceled prerequisite no longer blocks step 2
      {
        issueId: "2",
        dependsOnId: "ext2",
        key: "BGP-8",
        title: "Dropped step",
        status: "canceled",
        product: "BGP",
        reachable: true,
      },
    ];

    const wf = buildProjectWorkflow(nodes, edges);
    expect(wf.counts).toEqual({
      done: 0,
      inProgress: 0,
      ready: 1,
      blocked: 1,
      parked: 0,
      waitingOn: 0,
    });
    expect(wf.steps[0]?.workflowState).toBe("blocked");
    expect(wf.steps[0]?.blockedBy).toEqual([
      {
        key: "BGP-9",
        title: "Ship API",
        status: "open",
        product: "BGP",
        inProject: false,
      },
    ]);
    expect(wf.steps[0]?.hiddenBlockers).toBe(1);
    expect(wf.steps[1]?.workflowState).toBe("ready");
    expect(wf.steps[1]?.blockedBy).toEqual([]);
  });
});
