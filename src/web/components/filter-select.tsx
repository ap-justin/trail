import { Select as SelectPrimitive } from "@base-ui/react/select";
import {
  HourglassIcon,
  type LucideIcon,
  PackageIcon,
  ShapesIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { KeyPill } from "@/components/text";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  WebItemType,
  WebProductRefView,
  WebWaitingOnOptionView,
} from "@/lib/api-types";
import { cn } from "@/lib/utils";

/**
 * A single-choice filter menu, "All …" first with a check on the chosen row. As a chip
 * (the default): an outline trigger with a glyph and the chosen label, named by `label`.
 * With `fieldLabel`: that word above a full-width trigger, as the Filters sheet stacks
 * them, the chosen option's `before` beside its label. `onChange` gets Base UI's event
 * details as its second argument.
 */
export function FilterSelect<T extends string>({
  label,
  fieldLabel,
  allLabel,
  icon: Icon,
  chipLead,
  options,
  value,
  onChange,
  disabled,
  className,
}: {
  label: string;
  fieldLabel?: string;
  allLabel: string;
  /** Leads a chip; without one the label stands alone. */
  icon?: LucideIcon;
  /** Leads a chip's chosen label and stays whole while the label truncates: `Waiting on`. */
  chipLead?: string;
  /** `before` and `after` flank the label in the menu; a chip's trigger shows the label alone. */
  options: { value: T; label: string; before?: ReactNode; after?: ReactNode }[];
  value: T | null;
  onChange: (value: T | null) => void;
  disabled?: boolean;
  /** On the chip's trigger. */
  className?: string;
}) {
  const items: {
    value: T | null;
    label: string;
    before?: ReactNode;
    after?: ReactNode;
  }[] = [{ value: null, label: allLabel }, ...options];
  // a value gone from the options (a bot no longer listed) reads as the All label
  const chosenItem = (chosen: T | null) =>
    items.find((item) => item.value === chosen);
  const leadShown = chipLead !== undefined && !!chosenItem(value)?.value;
  return (
    <Select
      items={items}
      value={value}
      onValueChange={onChange}
      disabled={disabled}
    >
      {fieldLabel ? (
        <div className="flex flex-col gap-1.5">
          <SelectPrimitive.Label className="w-fit font-medium">
            {fieldLabel}
          </SelectPrimitive.Label>
          <SelectTrigger className="w-full">
            <SelectValue>
              {(chosen: T | null) => {
                const item = chosenItem(chosen);
                return item ? (
                  <>
                    {item.before}
                    <span className="min-w-0 truncate">{item.label}</span>
                  </>
                ) : (
                  allLabel
                );
              }}
            </SelectValue>
          </SelectTrigger>
        </div>
      ) : (
        // whole by default, so a row too narrow wraps it; a chosen name truncates at max-w-48
        // either way. With a lead the chip also gives way, and only the name shrinks: the
        // vendored line-clamp-1 makes SelectValue overflow:hidden, so it can shrink to
        // nothing, and the lead sits outside it.
        <SelectTrigger
          aria-label={label}
          className={cn(
            "font-medium",
            leadShown ? "min-w-0" : "shrink-0",
            className,
          )}
        >
          {Icon && <Icon aria-hidden="true" className="size-3.5" />}
          {leadShown && (
            <>
              <span className="shrink-0">{chipLead}</span>{" "}
            </>
          )}
          <SelectValue>
            {(chosen: T | null) => {
              const item = chosenItem(chosen);
              if (!item || item.value === null) return allLabel;
              return (
                <span className="max-w-48 min-w-0 truncate">{item.label}</span>
              );
            }}
          </SelectValue>
        </SelectTrigger>
      )}
      {/* as wide as its widest item, titles included, inside the viewport */}
      <SelectContent
        alignItemWithTrigger={false}
        align="start"
        className="w-auto min-w-(--anchor-width) max-w-(--available-width)"
      >
        <SelectGroup>
          {items.map((item) => (
            <SelectItem
              key={item.value ?? ""}
              value={item.value}
              label={item.label}
              // the item's text part is shrink-0 in components/ui: let it give way, so a
              // long name truncates instead of running out of a viewport-wide menu
              className="*:first:min-w-0 *:first:shrink!"
            >
              {item.before}
              {item.before && " "}
              <span className="min-w-0 truncate">{item.label}</span>
              {item.after}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

/**
 * Below lg, one Filters button in place of a row of filter chips; it opens a bottom
 * sheet titled Filters that stacks `children` (`FilterSelect`s with a `fieldLabel`),
 * which apply as they change. The primary button closes the sheet.
 */
export function FiltersSheet({
  activeCount,
  doneLabel,
  children,
  className,
}: {
  /** Filters in force, counted on the button. */
  activeCount: number;
  /** The primary button: "Show 12 events". */
  doneLabel: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Dialog>
      <DialogTrigger
        render={<Button variant="outline" className={className} />}
      >
        <SlidersHorizontalIcon data-icon="inline-start" aria-hidden="true" />
        Filters
        {activeCount > 0 && (
          <>
            {" "}
            <span className="font-normal text-muted-foreground">
              {activeCount} <span className="sr-only">in use</span>
            </span>
          </>
        )}
      </DialogTrigger>
      <DialogContent
        showCloseButton={false}
        className="inset-x-0 top-auto bottom-0 max-w-none translate-none gap-5 rounded-none rounded-t-3xl p-4 ring-0 sm:max-w-none"
      >
        <DialogTitle className="text-lg font-semibold">Filters</DialogTitle>
        <div className="flex flex-col gap-4">{children}</div>
        <DialogClose render={<Button className="w-full" />}>
          {doneLabel}
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}

/**
 * "All products" or one of `products`, the name then its key as a pill. Lists exactly the
 * products it is given: on a project page, the ones the viewer can see.
 */
export function ProductSelect({
  products,
  value,
  onChange,
  fieldLabel,
  icon = PackageIcon,
  className,
}: {
  products: WebProductRefView[];
  /** Set inside the Filters sheet: the word above the trigger. */
  fieldLabel?: string;
  /** A product key, or null for all products. */
  value: string | null;
  onChange: (key: string | null) => void;
  /** Null leaves the chip without its glyph, where a row has no room for one. */
  icon?: LucideIcon | null;
  /** On the chip's trigger. */
  className?: string;
}) {
  return (
    <FilterSelect
      className={className}
      label="Filter by product"
      fieldLabel={fieldLabel}
      allLabel="All products"
      icon={icon ?? undefined}
      options={products.map((p) => ({
        value: p.key,
        label: p.name,
        // the space keeps the option's name "trail TRL"; flex drops it visually
        after: (
          <>
            {" "}
            <KeyPill>{p.key}</KeyPill>
          </>
        ),
      }))}
      value={value}
      onChange={(key) => onChange(key)}
    />
  );
}

const TYPE_OPTIONS: { value: WebItemType; label: string }[] = [
  { value: "issue", label: "Issues" },
  { value: "todo", label: "Todos" },
  { value: "note", label: "Notes" },
];

/** Issues, Todos or Notes, under the caller's `allLabel` for no type. */
export function TypeSelect({
  value,
  onChange,
  fieldLabel,
  allLabel,
}: {
  value: WebItemType | null;
  onChange: (type: WebItemType | null) => void;
  /** Set inside the Filters sheet: the word above the trigger. */
  fieldLabel?: string;
  /** The name for null, which differs by list: the feed's includes notes, a work list's doesn't. */
  allLabel: string;
}) {
  return (
    <FilterSelect
      label="Filter by type"
      fieldLabel={fieldLabel}
      allLabel={allLabel}
      icon={ShapesIcon}
      options={TYPE_OPTIONS}
      value={value}
      onChange={onChange}
    />
  );
}

// the server matches a name ignoring the case of A-Z alone
const foldAZ = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * Whom the listed items wait on: "Waiting on" for anyone, or one name with its count.
 * `value` is the name as the URL has it, shown in the casing of the option it matches; a
 * name no listed item waits on any more stays listed, so it still reads as set.
 */
export function WaitingOnSelect({
  options,
  value,
  onChange,
  fieldLabel,
}: {
  options: WebWaitingOnOptionView[];
  value: string | null;
  onChange: (name: string | null) => void;
  /** Set inside the Filters sheet: the word above the trigger. */
  fieldLabel?: string;
}) {
  const matched =
    value === null
      ? undefined
      : options.find((o) => foldAZ(o.name) === foldAZ(value));
  const listed =
    value === null || matched
      ? options
      : [...options, { name: value, count: 0 }];
  return (
    <FilterSelect
      label="Filter by waiting on"
      fieldLabel={fieldLabel}
      allLabel="Waiting on"
      icon={HourglassIcon}
      chipLead="Waiting on"
      options={listed.map((o) => ({
        value: o.name,
        label: o.name,
        after: o.count > 0 && (
          <>
            {" "}
            <span className="ml-auto text-2xs text-muted-foreground">
              {o.count}
            </span>
          </>
        ),
      }))}
      value={matched?.name ?? value}
      onChange={(name) => onChange(name)}
    />
  );
}
