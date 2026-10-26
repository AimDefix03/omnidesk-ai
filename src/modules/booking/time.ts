import { ApiError } from "../identity/http";

const isoWithZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

export type WeeklyInterval = { weekday: number; startMinute: number; endMinute: number };
type LocalDateTime = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };

export function parseInstant(value: unknown, field: string): Date {
  if (typeof value !== "string" || !isoWithZone.test(value)) throw new ApiError(422, "invalid_time", `${field} must be an ISO instant with a time zone`);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new ApiError(422, "invalid_time", `${field} is invalid`);
  return date;
}

export function localDateTime(instant: Date, timeZone: string): LocalDateTime {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, part.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  return { year, month, day, hour: Number(parts.hour), minute: Number(parts.minute), weekday: (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7 };
}

export function localWallTimeToInstant(value: unknown, timeZone: string): Date {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    throw new ApiError(422, "invalid_local_time", "Expected local date and time without an offset");
  }
  const [datePart, timePart] = value.split("T");
  const [year, month, day] = datePart.split("-").map(Number);
  const [hour, minute] = timePart.split(":").map(Number);
  const nominal = Date.UTC(year, month - 1, day, hour, minute);
  if (new Date(nominal).toISOString().slice(0, 16) !== value || minute % 15 !== 0) {
    throw new ApiError(422, "invalid_local_time", "Local time must be valid and align to 15 minutes");
  }
  const matches: Date[] = [];
  for (let epoch = nominal - 14 * 3_600_000; epoch <= nominal + 14 * 3_600_000; epoch += 900_000) {
    const candidate = new Date(epoch);
    const local = localDateTime(candidate, timeZone);
    if (local.year === year && local.month === month && local.day === day && local.hour === hour && local.minute === minute) matches.push(candidate);
  }
  if (matches.length !== 1) throw new ApiError(422, matches.length ? "ambiguous_local_time" : "nonexistent_local_time", "Choose a different time around the daylight saving change");
  return matches[0];
}

export function withinWeeklyHours(start: Date, end: Date, timeZone: string, intervals: WeeklyInterval[]): boolean {
  const a = localDateTime(start, timeZone);
  const b = localDateTime(end, timeZone);
  const startMinute = a.hour * 60 + a.minute;
  const endMinute = b.hour * 60 + b.minute;
  const sameDay = a.year === b.year && a.month === b.month && a.day === b.day;
  const nextMidnight = endMinute === 0 && Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day) === 86_400_000;
  return intervals.some((interval) => interval.weekday === a.weekday && startMinute >= interval.startMinute && (
    (sameDay && endMinute <= interval.endMinute) || (nextMidnight && interval.endMinute === 1440)
  ));
}

export function isQuarterHour(instant: Date): boolean {
  return instant.getTime() % 900_000 === 0;
}

export function rangesOverlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart < bEnd && bStart < aEnd;
}
