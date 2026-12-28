import { TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { KeyPill, TeamBadge } from "@/components/text";
import { Checkbox } from "@/components/ui/checkbox";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type {
  BotAccessOwnerRequestView as RequestView,
  BotAccessScopeView as Scope,
} from "@/lib/api-types";
import { cn } from "@/lib/utils";

type Action = NonNullable<Scope["actions"]>[number];
export const actions = {
  read: "View items, comments, and projects",
  issues: "Create and edit items and projects",
  comments: "Post comments on reachable items",
  status_updates: "Post product and project status updates",
  admin: "Manage products, imports and labels",
} satisfies Record<Action, string>;
export const actionKeys = Object.keys(actions) as Action[];

export const levels = {
  inbox: "Inbox only",
  scoped: "Scoped",
  all: "All access",
};
type Level = keyof typeof levels;
export function levelOf(scope: Scope): Level {
  return scope.inboxOnly
    ? "inbox"
    : scope.products === null &&
        scope.projects === null &&
        scope.actions === null
      ? "all"
      : "scoped";
}
export const accessLabel = (scope: Scope) => levels[levelOf(scope)];

export function Segments<T extends string>({
  label,
  choices,
  value,
  onChange,
}: {
  label: string;
  choices: Record<T, string>;
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      variant="segmented"
      value={[value]}
      className="max-lg:w-full"
      onValueChange={([next]) => {
        if (next) onChange(next as T);
      }}
    >
      {(Object.keys(choices) as T[]).map((id) => (
        <ToggleGroupItem
          key={id}
          value={id}
          className={cn(
            "transition-colors max-lg:shrink max-lg:text-xs max-lg:whitespace-normal motion-reduce:transition-none",
            label === "Reach" ? "max-lg:grow" : "max-lg:flex-1",
          )}
        >
          {choices[id]}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

export function Marker({
  current,
  selected,
  requested,
}: {
  current?: boolean;
  selected: boolean;
  requested: boolean;
}) {
  if (current === undefined)
    return requested ? (
      <span className="shrink-0 text-2xs text-muted-foreground">Requested</span>
    ) : null;
  if (current === selected) return null;
  return (
    <span
      className={cn(
        "shrink-0 text-2xs font-medium",
        selected ? "text-success" : "text-destructive",
      )}
    >
      {selected ? "Added" : "Removed"}
    </span>
  );
}

type Axis = "products" | "projects" | "actions";

function Checklist<T extends string>({
  title,
  axis,
  options,
  request,
  value,
  onChange,
  render,
}: {
  title: string;
  axis: Axis;
  options: T[];
  request: RequestView;
  value: T[] | null;
  onChange: (v: T[]) => void;
  render: (id: T, marker: ReactNode) => ReactNode;
}) {
  const current = request.bot.currentScope;
  const original = request.requestedScope;
  const allowed = (s: Scope, id: T) =>
    s[axis] === null || (s[axis] as string[]).includes(id);
  const checked = value ?? options;
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1.5 w-full font-medium">
        {title}
        <span className="float-right text-xs font-normal text-muted-foreground">
          {checked.length} of {options.length}
        </span>
      </legend>
      <div
        className={cn(
          "divide-y divide-rule rounded-xl border",
          options.length > 10 && "lg:max-h-72 lg:overflow-y-auto",
        )}
      >
        {!options.length && (
          <p className="p-3 text-xs text-muted-foreground">
            No {axis} available
          </p>
        )}
        {options.map((id) => {
          const selected = checked.includes(id);
          const marker = (
            <Marker
              current={current ? allowed(current, id) : undefined}
              selected={selected}
              requested={allowed(original, id)}
            />
          );
          return (
            // biome-ignore lint/a11y/noLabelWithoutControl: Base UI's Checkbox renders the input inside the label.
            <label
              key={id}
              className={cn(
                "flex min-h-11 cursor-pointer items-start gap-2 px-3 py-3 hover:bg-accent lg:min-h-9 lg:px-2.5 lg:py-2",
                selected && "font-medium",
              )}
            >
              {/* beside the first line of a name that wraps */}
              <span className="flex h-lh shrink-0 items-center">
                <Checkbox
                  checked={selected}
                  className="max-lg:size-4.5 motion-reduce:transition-none"
                  onCheckedChange={(next) =>
                    onChange(
                      next ? [...checked, id] : checked.filter((v) => v !== id),
                    )
                  }
                />
              </span>
              {render(id, marker)}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export type Selection = Pick<Scope, "products" | "projects" | "actions">;
export function finalSelection(level: Level, selection: Selection) {
  if (level === "inbox")
    return {
      inboxOnly: true as const,
      products: [],
      projects: [],
      actions: [],
    };
  if (level === "all") return { products: null, projects: null, actions: null };
  return selection;
}

export function TrackerEditor({
  request,
  level,
  onLevel,
  selection,
  onChange,
  targetError,
  actionError,
}: {
  request: RequestView;
  level: Level;
  onLevel: (level: Level) => void;
  selection: Selection;
  onChange: (value: Selection) => void;
  targetError?: string;
  actionError?: string;
}) {
  const invite = request.kind === "invite";
  const label = invite
    ? "Ceiling"
    : request.kind === "signup"
      ? "Permissions"
      : "Final permissions";
  const id = useId();
  const products = new Map(request.availableProducts.map((p) => [p.key, p]));
  const projects = new Map(
    request.availableProjects.map((p) => [p.slug, p.name]),
  );
  return (
    <section className="grid min-w-0 gap-4 lg:gap-5">
      <div>
        <h3 className="mb-2 text-base font-semibold">{label}</h3>
        {invite && (
          <p className="-mt-1 mb-2.5 text-xs text-muted-foreground lg:text-sm">
            The most a bot can get by joining. A bot that asks for more comes to
            you for a code.
          </p>
        )}
        <Segments
          label={label}
          value={level}
          choices={levels}
          onChange={onLevel}
        />
        <p className="mt-2 text-xs text-muted-foreground">
          {level === "all" ? (
            <>
              <TriangleAlertIcon
                aria-hidden="true"
                className="mr-1 inline size-3.5"
              />
              All actions, including admin, on every current and future product
              and project.
            </>
          ) : level === "inbox" ? (
            "Inbox and messaging only. No product or project access."
          ) : request.kind !== "scope_edit" ? (
            "Limit access to the products, projects, and actions checked below."
          ) : (
            `Review the products, projects and actions ${request.bot.name} requested.`
          )}
        </p>
      </div>
      {level === "scoped" && (
        <>
          <fieldset
            tabIndex={-1}
            aria-invalid={!!targetError}
            aria-describedby={targetError ? id : undefined}
            className="min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <legend className="sr-only">Products and projects</legend>
            {selection.products === null && (
              <p className="mb-2 text-xs">
                Includes future products and projects. Uncheck one to limit
                access to the selected entries.
              </p>
            )}
            <div className="grid gap-4 lg:grid-cols-[minmax(0,19fr)_minmax(0,25fr)] lg:gap-5">
              <Checklist
                title="Products"
                axis="products"
                request={request}
                options={[...products.keys()]}
                value={selection.products}
                onChange={(next) =>
                  onChange({
                    ...selection,
                    products: next,
                    projects: selection.projects ?? [...projects.keys()],
                  })
                }
                render={(key, marker) => {
                  const product = products.get(key);
                  return (
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span>{product?.name}</span>
                      <KeyPill>{key}</KeyPill>
                      {product?.kind === "team" && <TeamBadge />}
                      {marker}
                    </span>
                  );
                }}
              />
              <Checklist
                title="Projects"
                axis="projects"
                request={request}
                options={[...projects.keys()]}
                value={selection.projects}
                onChange={(next) =>
                  onChange({
                    ...selection,
                    projects: next,
                    products: selection.products ?? [...products.keys()],
                  })
                }
                render={(slug, marker) => (
                  <>
                    <span className="flex min-w-0 flex-wrap gap-x-2 max-lg:flex-col lg:items-baseline">
                      <span className="min-w-0">{projects.get(slug)}</span>
                      <span className="font-mono text-xs font-normal text-muted-foreground">
                        {slug}
                      </span>
                    </span>
                    {marker}
                  </>
                )}
              />
            </div>
            {targetError && (
              <p id={id} className="mt-1 text-xs text-destructive">
                {targetError}
              </p>
            )}
          </fieldset>
          <fieldset
            tabIndex={-1}
            aria-label="Allowed actions"
            aria-invalid={!!actionError}
            aria-describedby={actionError ? `${id}-actions` : undefined}
            className="min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Checklist
              title="Actions"
              axis="actions"
              request={request}
              options={actionKeys}
              value={selection.actions}
              onChange={(next) => onChange({ ...selection, actions: next })}
              render={(action, marker) => (
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="font-mono text-xs">{action}</span>
                  <span className="text-xs font-normal text-muted-foreground max-lg:order-last max-lg:w-full">
                    {actions[action]}
                  </span>
                  {marker}
                </span>
              )}
            />
            {selection.actions === null && (
              <p className="mt-1 text-xs text-muted-foreground">
                Includes future actions.
              </p>
            )}
            {actionError && (
              <p id={`${id}-actions`} className="mt-1 text-xs text-destructive">
                {actionError}
              </p>
            )}
          </fieldset>
        </>
      )}
    </section>
  );
}
