import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, test, vi } from "vitest";
import {
  NO_PROJECT_FILTERS,
  ProjectView,
  type ProjectViewProps,
} from "@/components/project";
import type {
  ProjectPageView,
  StepFilters,
} from "@/components/project-workflow";
import type { ProjectProgress, WebProjectDetailView } from "@/lib/api-types";
import {
  docsSite,
  projectDetail,
  statusUpdate,
  trail,
  workflowStep,
} from "@/test/fixtures";

type Step = WebProjectDetailView["workflow"]["steps"][number];

const now = new Date("2026-11-28T12:00:00.000Z");

const finished = [
  workflowStep({
    key: "TRL-1",
    title: "Store prerequisites",
    status: "done",
    workflowState: "done",
    blocks: ["TRL-2"],
  }),
  workflowStep({
    step: 2,
    stage: 2,
    key: "TRL-2",
    title: "Order the steps",
    status: "done",
    workflowState: "done",
    dependsOn: ["TRL-1"],
  }),
];
const waiting = workflowStep({
  step: 3,
  stage: 3,
  key: "TRL-3",
  title: "Pick the launch day",
  workflowState: "waiting_on",
  waitingOn: "Sam",
  parkedUntil: null,
  ask: "Choose between the 4th and the 11th",
  waitingSince: "2026-11-27T09:00:00.000Z",
  choices: null,
  blocks: ["DOC-9", "TRL-5"],
});
const ready = workflowStep({
  step: 4,
  stage: 3,
  key: "TRL-4",
  title: "Read steps in the app",
  dependsOn: ["TRL-2"],
});
const doneInOpenStage = workflowStep({
  step: 5,
  stage: 3,
  key: "DOC-7",
  title: "Outline the guide",
  product: docsSite.key,
  status: "done",
  workflowState: "done",
});
const blocked = workflowStep({
  step: 6,
  stage: 4,
  key: "DOC-9",
  title: "Publish the guide",
  product: docsSite.key,
  workflowState: "blocked",
  dependsOn: ["TRL-3", "OPB-2", "TRL-2"],
  blockedBy: [
    {
      key: "TRL-3",
      title: "Pick the launch day",
      status: "open",
      product: trail.key,
      inProject: true,
    },
    {
      key: "OPB-2",
      title: "Send the launch message",
      status: "open",
      product: "OPB",
      inProject: false,
    },
  ],
  hiddenBlockers: 1,
});
const steps = [...finished, waiting, ready, doneInOpenStage, blocked];

/** The project whose steps are `inScope`, its figures counted from them. */
function projectOf(
  inScope: Step[],
  {
    progress,
    ...overrides
  }: Partial<Omit<WebProjectDetailView, "progress">> & {
    progress?: Partial<ProjectProgress>;
  } = {},
): WebProjectDetailView {
  const of = (state: Step["workflowState"]) =>
    inScope.filter((step) => step.workflowState === state).length;
  const counts = {
    done: of("done"),
    inProgress: of("in_progress"),
    ready: of("ready"),
    blocked: of("blocked"),
    parked: of("parked"),
    waitingOn: of("waiting_on"),
  };
  return projectDetail({
    products: [docsSite, trail],
    workflowCounts: counts,
    workflow: { counts, steps: inScope },
    ...overrides,
    progress: {
      ...projectDetail().progress,
      itemsInScope: inScope.length,
      itemsDone: counts.done,
      itemsTriage: 0,
      itemsCanceled: 0,
      donePercent: inScope.length === counts.done ? 100 : 50,
      ...progress,
    },
  });
}

/** The project page with its view and filters held as the route holds them in the URL. */
function ProjectPage({
  project,
  statusUpdates = {
    status: "ready",
    data: { items: [], nextCursor: null },
  },
}: {
  project: WebProjectDetailView;
  statusUpdates?: ProjectViewProps["statusUpdates"];
}) {
  const [view, setView] = useState<ProjectPageView>("workflow");
  const [filters, setFilters] = useState<StepFilters>({
    state: null,
    product: null,
  });
  return (
    <ProjectView
      project={{ status: "ready", data: project }}
      view={view}
      onViewChange={setView}
      stepState={filters.state}
      onStepFiltersChange={setFilters}
      items={{ status: "loading" }}
      counts={null}
      noteCounts={null}
      notes={{ status: "loading" }}
      statusUpdates={statusUpdates}
      filters={{ ...NO_PROJECT_FILTERS, product: filters.product }}
      onFiltersChange={vi.fn()}
      waitingOn={null}
      waitingOnOptions={[]}
      onWaitingOnChange={vi.fn()}
      onRetryProject={vi.fn()}
      onRetryItems={vi.fn()}
      onRetryNotes={vi.fn()}
      onRetryStatusUpdates={vi.fn()}
      now={now}
    />
  );
}

const renderPage = (project = projectOf(steps)) => {
  render(<ProjectPage project={project} />);
  return userEvent.setup();
};

const rowLink = (name: string) => screen.queryByRole("link", { name });
const rowOf = (name: string) => {
  // a blocker names a step too, in another step's row
  const row = document.querySelector(
    `li > a[aria-label="${name}"]`,
  )?.parentElement;
  if (!row) throw new Error(`no ${name} row`);
  return row;
};
/** Every row on the page, by key, in reading order. */
const shownKeys = () =>
  [...document.querySelectorAll<HTMLAnchorElement>("li > a[aria-label]")].map(
    (a) => a.getAttribute("aria-label")?.split(" ")[0],
  );
const stateFilter = () =>
  screen.getByRole("group", { name: "Filter by state" });
const before = (first: Element, second: Element) =>
  Boolean(
    first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
  );

describe("the workflow", () => {
  test("reads progress, then the steps by stage: finished stages in one folded line, open ones with their size", () => {
    renderPage();
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent),
    ).toEqual(["Stages 1 to 2 2 steps done", "Stage 3", "Stage 4", "Details"]);
    expect(screen.getByRole("region", { name: "Stage 3" })).toHaveTextContent(
      /^Stage 3 3 parallel steps/,
    );
    expect(screen.getByRole("region", { name: "Stage 4" })).toHaveTextContent(
      /^Stage 4 1 step/,
    );
    expect(shownKeys()).toEqual(["TRL-3", "TRL-4", "DOC-9"]);
    expect(
      before(
        screen.getByRole("region", { name: "Progress" }),
        screen.getByText("Waiting on Sam"),
      ),
    ).toBe(true);
  });

  test("the folded line opens the finished stages' steps and folds them again", async () => {
    const user = renderPage();
    const fold = screen.getByRole("button", { name: /^Stages 1 to 2/ });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    await user.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(shownKeys().slice(0, 2)).toEqual(["TRL-1", "TRL-2"]);
    await user.click(fold);
    expect(rowLink("TRL-1 Store prerequisites")).toBeNull();
  });

  test("an open stage keeps its done steps behind a line under the others", async () => {
    const user = renderPage();
    const fold = screen.getByRole("button", { name: "1 step done" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    await user.click(fold);
    expect(shownKeys()).toEqual(["TRL-3", "TRL-4", "DOC-7", "DOC-9"]);
  });

  test("finished stages on either side of an open one fold apart", () => {
    renderPage(
      projectOf([
        workflowStep({ key: "TRL-1", status: "done", workflowState: "done" }),
        workflowStep({ step: 2, stage: 2, key: "DOC-2", product: "DOC" }),
        workflowStep({
          step: 3,
          stage: 3,
          key: "TRL-3",
          status: "done",
          workflowState: "done",
        }),
      ]),
    );
    expect(
      screen.getByRole("button", { name: "Stage 1 1 step done" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Stage 3 1 step done" }),
    ).toBeInTheDocument();
  });

  test("a waiting step names the person and the ask in its row, and what it unlocks", () => {
    renderPage();
    const row = rowOf("TRL-3 Pick the launch day");
    expect(within(row).getByText("Waiting")).toBeVisible();
    expect(row).toHaveTextContent(
      "Waiting on Sam" + "Choose between the 4th and the 11th",
    );
    expect(row).toHaveTextContent("Unlocks DOC-9, TRL-5");
  });

  test("a parked step says until when and why, and the state filter finds it", async () => {
    const parkedUntil = new Date(new Date().getFullYear(), 11, 26, 9);
    const parked = workflowStep({
      step: 7,
      stage: 3,
      key: "TRL-7",
      title: "Check the price",
      workflowState: "parked",
      parkedUntil: parkedUntil.toISOString(),
      parkedReason: "The price check runs then",
    });
    const user = renderPage(projectOf([...steps, parked]));
    const row = rowOf("TRL-7 Check the price");
    expect(within(row).getByText("Parked")).toBeVisible();
    expect(row).toHaveTextContent(
      "Parked until Dec 26, 09:00: The price check runs then",
    );
    await user.click(
      within(stateFilter()).getByRole("button", { name: "Parked 1" }),
    );
    expect(shownKeys()).toEqual(["TRL-7"]);
  });

  test("a blocked step links each blocker, says which is outside the project, and counts the hidden ones", () => {
    renderPage();
    const row = rowOf("DOC-9 Publish the guide");
    expect(within(row).getByText("Blocked")).toBeVisible();
    expect(
      within(row).getByRole("link", { name: "TRL-3 Pick the launch day" }),
    ).toHaveAttribute("href", "/products/TRL/3");
    const outside = within(row).getByRole("link", {
      name: "OPB-2 Send the launch message",
    });
    expect(outside).toHaveAttribute("href", "/products/OPB/2");
    expect(outside.parentElement).toHaveTextContent("outside this project");
    expect(within(row).getAllByText("outside this project")).toHaveLength(1);
    expect(row).toHaveTextContent("and 1 item in a hidden product");
    // what blocks it is not said twice
    expect(row).toHaveTextContent("After TRL-2");
  });

  test("a blocker still in triage says so, not that it is outside the project", () => {
    renderPage(
      projectOf([
        workflowStep({
          workflowState: "blocked",
          dependsOn: ["TRL-12"],
          blockedBy: [
            {
              key: "TRL-12",
              title: "Name the states",
              status: "triage",
              product: trail.key,
              inProject: false,
            },
          ],
        }),
      ]),
    );
    const row = rowOf("TRL-40 Read steps from the project");
    const blocker = within(row).getByRole("link", {
      name: "TRL-12 Name the states",
    });
    expect(blocker.parentElement).toHaveTextContent(/in triage$/);
    expect(row).not.toHaveTextContent("outside this project");
  });

  test("a step held only by hidden items says so without a link", () => {
    renderPage(
      projectOf([
        workflowStep({ workflowState: "blocked", hiddenBlockers: 2 }),
      ]),
    );
    const row = rowOf("TRL-40 Read steps from the project");
    expect(row).toHaveTextContent("Blocked by 2 items in hidden products");
    expect(within(row).getAllByRole("link")).toHaveLength(1);
  });

  test("with every step done nothing folds and no state is left to filter to", () => {
    renderPage(projectOf(finished));
    expect(shownKeys()).toEqual(["TRL-1", "TRL-2"]);
    expect(screen.queryByRole("group", { name: "Filter by state" })).toBeNull();
    expect(screen.queryByRole("button", { expanded: false })).toBeNull();
    expect(screen.getByRole("region", { name: "Progress" })).toHaveTextContent(
      "100%",
    );
  });
});

describe("workflow filters", () => {
  test("a state lists its steps alone, done ones and finished stages gone", async () => {
    const user = renderPage();
    expect(
      within(stateFilter())
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["All 6", "Waiting 1", "Blocked 1", "Ready next 1"]);
    await user.click(
      within(stateFilter()).getByRole("button", { name: "Ready next 1" }),
    );
    expect(shownKeys()).toEqual(["TRL-4"]);
    expect(screen.queryByText(/steps? done/)).toBeNull();
    await user.click(
      within(stateFilter()).getByRole("button", { name: "All 6" }),
    );
    expect(shownKeys()).toEqual(["TRL-3", "TRL-4", "DOC-9"]);
  });

  test("the phone's select filters by state too, shows the chosen one and goes back to all", async () => {
    const user = renderPage();
    const select = screen.getByRole("combobox", { name: "Filter by state" });
    expect(select).toHaveTextContent(/^All states/);
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: "Blocked 1" }));
    expect(shownKeys()).toEqual(["DOC-9"]);
    expect(select).toHaveTextContent(/^Blocked/);
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: "All states" }));
    expect(shownKeys()).toEqual(["TRL-3", "TRL-4", "DOC-9"]);
  });

  test("a product narrows the steps and the state counts; a pair with no step says so and clears", async () => {
    const user = renderPage();
    await user.click(
      within(stateFilter()).getByRole("button", { name: "Ready next 1" }),
    );
    await user.click(screen.getByRole("combobox", { name: /product/i }));
    await user.click(await screen.findByRole("option", { name: /Docs site/ }));
    expect(
      screen.getByRole("heading", { name: "Nothing matches these filters" }),
    ).toBeInTheDocument();
    expect(
      within(stateFilter()).getByRole("button", { name: "Ready next 0" }),
    ).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(shownKeys()).toEqual(["TRL-3", "TRL-4", "DOC-9"]);
    // the button went with the message, so focus moves to the steps
    expect(document.activeElement).toContainElement(
      rowOf("TRL-3 Pick the launch day"),
    );
  });
});

describe("a project with no steps", () => {
  test("only items in triage: how many, and a link to them", () => {
    renderPage(projectOf([], { triageCount: 3, progress: { itemsTriage: 3 } }));
    expect(
      screen.getByRole("link", { name: "View 3 in triage" }),
    ).toHaveAttribute("href", "/projects/human-ui?view=list&status=open");
    expect(screen.queryByRole("region", { name: "Progress" })).toBeNull();
    expect(screen.queryByRole("group", { name: "View" })).toBeNull();
  });
});

describe("past status updates", () => {
  const updates = [
    statusUpdate({ id: "su-1", body: "Pages are drawn." }),
    statusUpdate({ id: "su-2", body: "The build has started." }),
  ];

  test("one folded line with the count opens the updates, read only", async () => {
    render(
      <ProjectPage
        project={projectOf(steps)}
        statusUpdates={{
          status: "ready",
          data: { items: updates, nextCursor: null },
        }}
      />,
    );
    const fold = screen.getByRole("button", { name: "Past status updates 2" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Pages are drawn.")).toBeNull();
    await userEvent.click(fold);
    expect(screen.getByText("Pages are drawn.")).toBeVisible();
    expect(screen.getByText("The build has started.")).toBeVisible();
  });

  test("nothing at all without one", () => {
    renderPage();
    expect(screen.queryByText(/status update/i)).toBeNull();
  });
});
