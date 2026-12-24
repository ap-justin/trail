// All formats are in the viewer's time zone and en-US month names, as drawn.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const monthDay = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});
const monthDayYear = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** `Nov 10`, or `Nov 10, 2025` outside the current year. */
export function formatDay(date: Date, now: Date): string {
  return date.getFullYear() === now.getFullYear()
    ? monthDay.format(date)
    : monthDayYear.format(date);
}

/** `just now` under a minute, `2m` under an hour, `1h` the same day, then `Nov 10`. */
export function formatRelative(iso: string, now: Date): string {
  const date = new Date(iso);
  const elapsed = now.getTime() - date.getTime();
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (isSameDay(date, now)) return `${Math.floor(elapsed / HOUR)}h`;
  return formatDay(date, now);
}

const waitUnits = [
  { ms: 24 * HOUR, short: "d", word: "day" },
  { ms: HOUR, short: "h", word: "hour" },
  { ms: MINUTE, short: "m", word: "minute" },
] as const;

/** Time since `iso` in its largest whole unit, a minute at least. */
function waited(iso: string, now: Date) {
  const elapsed = now.getTime() - new Date(iso).getTime();
  const unit = waitUnits.find((u) => elapsed >= u.ms) ?? waitUnits[2];
  return { count: Math.max(1, Math.floor(elapsed / unit.ms)), unit };
}

/** How long an ask has waited: `40m`, `5h`, `3d`. */
export function formatWaited(iso: string, now: Date): string {
  const { count, unit } = waited(iso, now);
  return `${count}${unit.short}`;
}

/** The same in words: `1 hour`, `2 days`. */
export function formatWaitedLong(iso: string, now: Date): string {
  const { count, unit } = waited(iso, now);
  return `${count} ${unit.word}${count === 1 ? "" : "s"}`;
}

function clock24(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** `Nov 10, 14:05`: 24-hour, no year. */
export function formatAbsolute(iso: string): string {
  const date = new Date(iso);
  return `${monthDay.format(date)}, ${clock24(date)}`;
}

/** A time ahead: `Dec 26, 09:00`, or `Jan 5, 2027, 09:00` outside the current year. */
export function formatUntil(iso: string, now: Date): string {
  const date = new Date(iso);
  return `${formatDay(date, now)}, ${clock24(date)}`;
}

/** A feed day header: `Today`, `Yesterday`, then `Nov 10`. */
export function formatDayHeader(iso: string, now: Date): string {
  const date = new Date(iso);
  if (isSameDay(date, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameDay(date, yesterday)) return "Yesterday";
  return formatDay(date, now);
}

/** A local-calendar-day key for grouping rows under one header. */
export function dayKey(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** Whole calendar days from the viewer's today to a `YYYY-MM-DD`: 0 on the day, negative once past. */
export function daysUntil(ymd: string, now: Date): number {
  const [year = 0, month = 1, day = 1] = ymd.split("-").map(Number);
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((Date.UTC(year, month - 1, day) - today) / 86_400_000);
}

/** A calendar date with no time (a project's target, `2026-12-04`) as `Dec 4`, by `formatDay`'s rule. */
export function formatDate(ymd: string, now: Date): string {
  const [year = 0, month = 1, day = 1] = ymd.split("-").map(Number);
  return formatDay(new Date(year, month - 1, day), now);
}

/** `Jan 19, 2027`, always with the year. */
export function formatFullDay(date: Date): string {
  return monthDayYear.format(date);
}

const time = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
});

/** `Dec 2, 9:41 AM`: the day by `formatDay`'s rule, then a 12-hour time. */
export function formatDayTime(iso: string, now: Date): string {
  const date = new Date(iso);
  return `${formatDay(date, now)}, ${time.format(date)}`;
}

/** The viewer's calendar date of `date` as `YYYY-MM-DD`, the value a date input holds. */
export function localYmd(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The last millisecond of a `YYYY-MM-DD` in the viewer's time zone, as ISO 8601 with its offset. */
export function endOfLocalDay(ymd: string): string {
  const [year = 0, month = 1, day = 1] = ymd.split("-").map(Number);
  const end = new Date(year, month - 1, day, 23, 59, 59, 999);
  const offset = -end.getTimezoneOffset();
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const sign = offset >= 0 ? "+" : "-";
  return `${ymd}T23:59:59.999${sign}${pad(offset / 60)}:${pad(offset % 60)}`;
}
