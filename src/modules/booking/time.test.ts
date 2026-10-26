import { describe, expect, it } from "vitest";

import { localWallTimeToInstant, rangesOverlap, withinWeeklyHours } from "./time";

describe("booking time rules", () => {
  it("resolves a local time to UTC without using the device timezone", () => {
    expect(localWallTimeToInstant("2026-06-01T09:00", "Europe/Rome").toISOString()).toBe("2026-06-01T07:00:00.000Z");
  });

  it("rejects missing and duplicated wall-clock times at DST transitions", () => {
    expect(() => localWallTimeToInstant("2026-03-29T02:30", "Europe/Rome")).toThrowError(expect.objectContaining({ code: "nonexistent_local_time" }));
    expect(() => localWallTimeToInstant("2026-10-25T02:30", "Europe/Rome")).toThrowError(expect.objectContaining({ code: "ambiguous_local_time" }));
  });

  it("checks a real UTC duration against local weekly hours across spring DST", () => {
    const start = new Date("2026-03-29T00:45:00.000Z");
    const end = new Date("2026-03-29T01:15:00.000Z");
    expect(withinWeeklyHours(start, end, "Europe/Rome", [{ weekday: 6, startMinute: 60, endMinute: 240 }])).toBe(true);
    expect(withinWeeklyHours(start, end, "Europe/Rome", [{ weekday: 6, startMinute: 60, endMinute: 180 }])).toBe(false);
  });

  it("treats adjacent appointment ranges as non-overlapping", () => {
    expect(rangesOverlap(new Date("2026-06-01T09:00Z"), new Date("2026-06-01T09:30Z"), new Date("2026-06-01T09:30Z"), new Date("2026-06-01T10:00Z"))).toBe(false);
  });
});
