import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import { ProjectsView, type ProjectsViewProps } from "@/components/projects";
import type { WorkflowCountsView } from "@/lib/api-types";
import { projectRow, teamAccessRow } from "@/test/fixtures";

const now = new Date("2026-11-11T09:53:00.000Z");

function renderProjects(overrides: Partial<ProjectsViewProps> = {}) {
  render(
    <ProjectsView
      status="ready"
      projects={[projectRow()]}
      onRetry={vi.fn()}
      now={now}
      {...overrides}
    />,
  );
}

const table = () => screen.getByRole("table");
const rowFor = (slug: string) => {
  const row = table().querySelector(`[data-project-slug="${slug}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`no ${slug} row`);
  return row;
};
const cardFor = (slug: string) => {
  const card = screen
    .getAllByRole("listitem")
    .find((li) => li.dataset.projectSlug === slug);
  if (!card) throw new Error(`no ${slug} card`);
  return card;
};
const cellsOf = (row: HTMLElement) => within(row).getAllByRole("cell");
const statesIn = (scope: HTMLElement) =>
  within(scope)
    .getAllByRole("listitem")
    .map((li) => li.textContent);
const counts = (overrides: Partial<WorkflowCountsView> = {}) => ({
  done: 0,
  inProgress: 0,
  ready: 0,
  blocked: 0,
  waitingOn: 0,
  ...overrides,
});

describe("projects", () => {
  test("the columns read Project, Products, Lead, Target, Workflow, Progress, Updated", () => {
    renderProjects();
    expect(
      within(table())
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toEqual([
      "Project",
      "Products",
      "Lead",
      "Target",
      "Workflow",
      "Progress",
      "Updated",
    ]);
  });

  test("a row reads name and goal, product keys, the lead with their avatar, target, the unfinished states, progress and age", () => {
    renderProjects();
    const cells = cellsOf(rowFor("human-ui"));
    expect(
      within(cells[0] as HTMLElement).getByRole("link", {
        name: "Human UI launch",
      }),
    ).toHaveAttribute("href", "/projects/human-ui");
    expect(cells[0]).toHaveTextContent(
      "People read the team's work in trail without asking a bot",
    );
    expect(cells[1]).toHaveTextContent(/^DOC OPB TRL\s*$/);
    expect(cells[2]).toHaveTextContent(/Gamma$/);
    expect(
      within(cells[2] as HTMLElement).getByRole("img", { name: "Gamma, bot" }),
    ).toBeVisible();
    expect(cells[3]).toHaveTextContent(/^Dec 4$/);
    expect(statesIn(cells[4] as HTMLElement)).toEqual([
      "1 waiting",
      "3 blocked",
      "3 in progress",
      "6 ready",
      "4 in triage",
    ]);
    expect(cells[5]).toHaveTextContent(/^18 of 31$/);
    expect(
      [...(cells[5] as HTMLElement).querySelectorAll("[data-segment]")].map(
        (s) => [
          s.getAttribute("data-segment"),
          (s as HTMLElement).style.flexGrow,
        ],
      ),
    ).toEqual([
      ["done", "18"],
      ["in_progress", "3"],
      ["waiting_on", "1"],
      ["blocked", "3"],
      ["ready", "6"],
    ]);
    expect(cells[6]).toHaveTextContent(/^41m$/);
  });

  test("neither the table nor the cards show a health or a status update", () => {
    renderProjects();
    expect(screen.queryByText("At risk")).toBeNull();
    expect(screen.queryByText(/Feed and product pages are drawn/)).toBeNull();
  });

  test("past three products the table counts the rest", () => {
    renderProjects({
      projects: [
        projectRow({
          products: [
            ...projectRow().products,
            { key: "WEB", name: "Website" },
            { key: "XYZ", name: "Exports" },
          ],
        }),
      ],
    });
    expect(cellsOf(rowFor("human-ui"))[1]).toHaveTextContent(
      /^DOC OPB TRL\s*\+2/,
    );
  });

  test('no target reads "None" in the table and drops Target from the card', () => {
    renderProjects({ projects: [projectRow({ targetDate: null })] });
    expect(cellsOf(rowFor("human-ui"))[3]).toHaveTextContent(/^None$/);
    expect(cardFor("human-ui")).not.toHaveTextContent("Target");
  });

  test("a target in another year keeps its year and may wrap, so it never runs into the next column", () => {
    renderProjects({ projects: [projectRow({ targetDate: "2027-01-15" })] });
    const target = cellsOf(rowFor("human-ui"))[3];
    expect(target).toHaveTextContent(/^Jan 15, 2027$/);
    expect(target).toHaveClass("whitespace-normal");
  });

  test("a card reads its states, its progress, then keys, lead and target", () => {
    renderProjects({ projects: [teamAccessRow()] });
    const card = cardFor("team-access");
    expect(statesIn(card)).toEqual([
      "1 blocked",
      "1 in progress",
      "2 ready",
      "2 in triage",
    ]);
    expect(card).toHaveTextContent(
      /6 of 10 items done\s*TRL\s*Lead Alpha\s*Target Nov 30$/,
    );
    expect(card.querySelector("[data-bar]")).not.toBeNull();
  });

  test("no items yet: the words and no bar, in the table and on the card", () => {
    renderProjects({
      projects: [
        projectRow({
          itemsInScope: 0,
          itemsDone: 0,
          triageCount: 0,
          workflowCounts: counts(),
        }),
      ],
    });
    expect(cellsOf(rowFor("human-ui"))[4]).toHaveTextContent(/^No items yet$/);
    expect(cardFor("human-ui")).toHaveTextContent("No items yet");
    expect(document.querySelector("[data-bar]")).toBeNull();
  });

  test("only triage items: how many are in triage, not No items yet", () => {
    renderProjects({
      projects: [
        projectRow({
          itemsInScope: 0,
          itemsDone: 0,
          triageCount: 4,
          workflowCounts: counts(),
        }),
      ],
    });
    expect(cellsOf(rowFor("human-ui"))[4]).toHaveTextContent(/^4 in triage$/);
    expect(cardFor("human-ui")).toHaveTextContent("4 in triage");
    expect(screen.queryByText("No items yet")).toBeNull();
    expect(document.querySelector("[data-bar]")).toBeNull();
  });

  test("every step done reads All done beside what is in triage", () => {
    renderProjects({
      projects: [
        projectRow({
          itemsInScope: 7,
          itemsDone: 7,
          triageCount: 2,
          workflowCounts: counts({ done: 7 }),
        }),
      ],
    });
    expect(statesIn(cellsOf(rowFor("human-ui"))[4] as HTMLElement)).toEqual([
      "All done",
      "2 in triage",
    ]);
  });

  test("an empty list says so", () => {
    renderProjects({ projects: [] });
    expect(
      screen.getByRole("heading", { name: "No projects yet" }),
    ).toBeInTheDocument();
  });

  test("a failed load says so and offers Try again", async () => {
    const onRetry = vi.fn();
    renderProjects({ status: "error", onRetry });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't load projects",
    );
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
