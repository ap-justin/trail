import { afterAll, describe, expect, test, vi } from "vitest";
import {
  formatAbsolute,
  formatDate,
  formatDayHeader,
  formatRelative,
  formatWaited,
  formatWaitedLong,
} from "@/lib/time";

// local-time constructors keep these independent of the machine's time zone
const now = new Date(2026, 10, 11, 15, 0, 0);
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const at = (...args: [number, number, number, number, number]) =>
  new Date(...args).toISOString();

describe("formatRelative", () => {
  test.each([
    [0, "just now"],
    [59_999, "just now"],
    [60_000, "1m"],
    [59 * 60_000 + 59_999, "59m"],
    [60 * 60_000, "1h"],
    [14 * 60 * 60_000 + 59 * 60_000, "14h"],
  ])("%i ms ago → %s", (ms, expected) => {
    expect(formatRelative(ago(ms), now)).toBe(expected);
  });

  test("an earlier day reads as its date, even under 24 hours", () => {
    expect(formatRelative(at(2026, 10, 10, 23, 30), now)).toBe("Nov 10");
  });

  test("another year carries the year", () => {
    expect(formatRelative(at(2025, 10, 10, 9, 0), now)).toBe("Nov 10, 2025");
  });
});

describe("formatAbsolute", () => {
  test.each([
    [at(2026, 10, 10, 9, 5), "Nov 10, 09:05"],
    [at(2026, 10, 10, 0, 0), "Nov 10, 00:00"],
    [at(2026, 10, 10, 23, 59), "Nov 10, 23:59"],
  ])("%s → %s", (iso, expected) => {
    expect(formatAbsolute(iso)).toBe(expected);
  });
});

describe("formatDayHeader", () => {
  test.each([
    [at(2026, 10, 11, 0, 0), "Today"],
    [at(2026, 10, 10, 23, 59), "Yesterday"],
    [at(2026, 10, 10, 0, 0), "Yesterday"],
    [at(2026, 10, 9, 23, 59), "Nov 9"],
  ])("%s → %s", (iso, expected) => {
    expect(formatDayHeader(iso, now)).toBe(expected);
  });

  test("Yesterday crosses a month boundary", () => {
    const first = new Date(2026, 11, 1, 8, 0);
    expect(formatDayHeader(at(2026, 10, 30, 20, 0), first)).toBe("Yesterday");
  });
});

describe("formatDate", () => {
  test("a calendar date reads as that day wherever the viewer is, the year only outside this one", () => {
    expect(formatDate("2026-12-04", now)).toBe("Dec 4");
    expect(formatDate("2027-01-31", now)).toBe("Jan 31, 2027");
  });
});

describe("formatWaited", () => {
  const hour = 60 * 60_000;
  test.each([
    [0, "1m", "1 minute"],
    [59_999, "1m", "1 minute"],
    [2 * 60_000, "2m", "2 minutes"],
    [59 * 60_000 + 59_999, "59m", "59 minutes"],
    [hour, "1h", "1 hour"],
    [23 * hour + 59 * 60_000, "23h", "23 hours"],
    [24 * hour, "1d", "1 day"],
    [3 * 24 * hour + 5 * hour, "3d", "3 days"],
  ])("%i ms reads %s, or %s in words", (ms, short, long) => {
    expect(formatWaited(ago(ms), now)).toBe(short);
    expect(formatWaitedLong(ago(ms), now)).toBe(long);
  });
});

// Node reads TZ when it is assigned, but the module's Intl formatters bind a zone when they are
// built, so each zone gets a fresh import. The suite has no TZ pin: a UTC runner would hide an
// offset sign or half-hour bug, so these cases set the zone themselves.
describe("viewer's-zone day helpers", () => {
  const originalTz = process.env.TZ;
  afterAll(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    vi.resetModules();
  });

  async function inZone(zone: string) {
    process.env.TZ = zone;
    vi.resetModules();
    return import("@/lib/time");
  }
  // newer ICU puts a narrow no-break space before AM/PM
  const plain = (text: string) => text.replace(/\s/g, " ");

  // a fixed instant, 2026-12-20 20:00 UTC; what day it is depends on the zone
  const instant = new Date("2026-12-20T20:00:00Z");
  const anyNow = new Date("2026-12-25T12:00:00Z");

  test.each([
    ["UTC", "2026-12-20", "2026-12-20T23:59:59.999+00:00", "Dec 20, 8:00 PM"],
    [
      "Asia/Kolkata",
      "2026-12-21",
      "2026-12-21T23:59:59.999+05:30",
      "Dec 21, 1:30 AM",
    ],
    [
      "America/St_Johns",
      "2026-12-20",
      "2026-12-20T23:59:59.999-03:30",
      "Dec 20, 4:30 PM",
    ],
  ])(
    "%s: the date of an instant, the end of that day and its day-time",
    async (zone, ymd, end, dayTime) => {
      const t = await inZone(zone);
      expect(t.localYmd(instant)).toBe(ymd);
      expect(t.endOfLocalDay(ymd)).toBe(end);
      expect(plain(t.formatDayTime(instant.toISOString(), anyNow))).toBe(
        dayTime,
      );
    },
  );

  test("a half-hour zone with daylight time takes its summer offset", async () => {
    const t = await inZone("America/St_Johns");
    expect(t.endOfLocalDay("2026-07-01")).toBe("2026-07-01T23:59:59.999-02:30");
  });

  test.each([
    ["spring forward", "2026-03-08", "2026-03-08T23:59:59.999-04:00"],
    ["fall back", "2026-11-01", "2026-11-01T23:59:59.999-05:00"],
  ])(
    "New York %s: the day's end carries the offset in force at its end",
    async (_name, ymd, end) => {
      const t = await inZone("America/New_York");
      expect(t.endOfLocalDay(ymd)).toBe(end);
      expect(t.localYmd(new Date(end))).toBe(ymd);
    },
  );

  test("New York's repeated hour reads as two clock times of one day", async () => {
    const t = await inZone("America/New_York");
    // 05:30Z is 1:30 EDT, 06:30Z is 1:30 EST
    expect(plain(t.formatDayTime("2026-11-01T05:30:00Z", anyNow))).toBe(
      "Nov 1, 1:30 AM",
    );
    expect(plain(t.formatDayTime("2026-11-01T06:30:00Z", anyNow))).toBe(
      "Nov 1, 1:30 AM",
    );
    expect(t.localYmd(new Date("2026-11-01T06:30:00Z"))).toBe("2026-11-01");
  });

  test("formatFullDay always carries the year, in the viewer's zone", async () => {
    const utc = await inZone("UTC");
    expect(utc.formatFullDay(new Date("2026-12-31T20:00:00Z"))).toBe(
      "Dec 31, 2026",
    );
    // the same instant is already January 1st in Kolkata
    const kolkata = await inZone("Asia/Kolkata");
    expect(kolkata.formatFullDay(new Date("2026-12-31T20:00:00Z"))).toBe(
      "Jan 1, 2027",
    );
  });
});
