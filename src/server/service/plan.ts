import { ServiceError, ValidationError } from "./errors.js";
import { type LinkInput, nonBlank } from "./validate.js";
import { findDependencyCycle, ITEM_DEPENDENCIES_MAX } from "./workflow.js";

/** Most todos one plan creates. */
export const PLAN_STEPS_MAX = 50;
/** Characters in a step's ref. */
export const PLAN_REF_MAX = 40;

/** One todo of a plan. */
export type PlanStep = {
  /** names the step inside the call, for other steps' `dependsOn` */
  ref: string;
  title: string;
  description?: string;
  /** a bot's id or name, or a person's id; left out, the product's owner, or the caller when it has none */
  assignee?: string;
  estimate?: number | null;
  priority?: number;
  labels?: string[];
  links?: LinkInput[];
  /** refs of steps in the same plan, or keys of items that exist */
  dependsOn?: string[];
};

/** What a step waits for: other steps of its plan, and items that already exist. */
export type StepNeeds = { steps: string[]; items: string[] };

/** Runs one step's part of the plan, a refusal naming the step. */
export function forStep<T>(ref: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ServiceError) {
      error.message = `step "${ref}": ${error.message}`;
    }
    throw error;
  }
}

/**
 * The plan's steps in the order sent, each with a trimmed ref and its
 * `dependsOn` split into steps and items. Refuses a ref that repeats or that
 * `isItemKey` takes for an item's key, a `dependsOn` entry that is neither a
 * step's ref nor an item's key, and a loop.
 */
export function planSteps<Step extends Pick<PlanStep, "ref" | "dependsOn">>(
  steps: Step[],
  isItemKey: (text: string) => boolean,
): { ref: string; step: Step; needs: StepNeeds }[] {
  if (steps.length === 0 || steps.length > PLAN_STEPS_MAX) {
    throw new ValidationError(
      `a plan takes 1 to ${PLAN_STEPS_MAX} steps; got ${steps.length}`,
    );
  }
  const refs = new Set<string>();
  for (const [at, step] of steps.entries()) {
    const ref = nonBlank(step.ref, `steps[${at}].ref`);
    if (isItemKey(ref)) {
      throw new ValidationError(
        `step "${ref}": a ref can't look like an item key, since dependsOn takes both: use a short name, like schema`,
      );
    }
    if (refs.has(ref)) {
      throw new ValidationError(
        `step "${ref}": two steps have this ref: give each step its own`,
      );
    }
    refs.add(ref);
  }
  const planned = steps.map((step) => {
    const ref = step.ref.trim();
    return { ref, step, needs: forStep(ref, () => needsOf(step, refs)) };
  });

  const needed = new Map(planned.map(({ ref, needs }) => [ref, needs.steps]));
  for (const { ref, needs } of planned) {
    const loop = findDependencyCycle(ref, needs.steps, () => needed);
    if (loop !== null) {
      throw new ValidationError(
        `step "${ref}": dependsOn closes a loop, ${loop.join(" → ")}: drop one of these dependencies`,
      );
    }
  }
  return planned;

  function needsOf({ dependsOn = [] }: Step, refs: Set<string>): StepNeeds {
    if (dependsOn.length > ITEM_DEPENDENCIES_MAX) {
      throw new ValidationError(
        `dependsOn takes at most ${ITEM_DEPENDENCIES_MAX} entries`,
      );
    }
    const needs = { steps: new Set<string>(), items: new Set<string>() };
    for (const sent of dependsOn) {
      const name = nonBlank(sent, "dependsOn");
      if (refs.has(name)) needs.steps.add(name);
      else if (isItemKey(name)) needs.items.add(name);
      else {
        throw new ValidationError(
          `dependsOn names "${name}", which is no step's ref in this plan and no item key like TRL-12`,
        );
      }
    }
    return { steps: [...needs.steps], items: [...needs.items] };
  }
}
