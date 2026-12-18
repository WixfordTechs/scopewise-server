import { business_clock_horizon_days } from "@modules/calendar/calendar.constants.js";
import type { BusinessCalendar } from "@modules/calendar/calendar.types.js";

/**
 * Business-hour clock (M4-T10). Pure functions of an instant and a calendar: no I/O, no
 * `Date.now()`, so every answer is reproducible in a test and in an audit.
 *
 * The walk is day by day in the calendar's own time zone. A "window" is the open interval of one
 * local day expressed as two UTC instants, which keeps daylight-saving zones correct without a
 * date library; Asia/Dhaka (the default) has no daylight saving.
 */

const minute_ms = 60_000;

export class BusinessClockError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "BusinessClockError";
    }
}

interface LocalDate {
    readonly year: number;
    readonly month: number; // 1–12
    readonly day: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
    const cached = formatters.get(timeZone);
    if (cached) return cached;
    const created = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
    });
    formatters.set(timeZone, created);
    return created;
};

/** Offset of `timeZone` from UTC at `instantMs`, in milliseconds (east is positive). */
const offsetAt = (timeZone: string, instantMs: number): number => {
    const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
    const asUtc = Date.UTC(
        get("year"),
        get("month") - 1,
        get("day"),
        get("hour"),
        get("minute"),
        get("second"),
    );
    return asUtc - Math.floor(instantMs / 1000) * 1000;
};

const localDateOf = (timeZone: string, instantMs: number): LocalDate => {
    const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
    return { year: get("year"), month: get("month"), day: get("day") };
};

/** The UTC instant at which the wall clock in `timeZone` reads `date` + `minuteOfDay`. */
const instantOf = (timeZone: string, date: LocalDate, minuteOfDay: number): number => {
    const wall = Date.UTC(date.year, date.month - 1, date.day, 0, minuteOfDay);
    // Two passes settle the offset even when the guess lands on the other side of a transition.
    const first = wall - offsetAt(timeZone, wall);
    return wall - offsetAt(timeZone, first);
};

const addDays = (date: LocalDate, days: number): LocalDate => {
    const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
    return {
        year: moved.getUTCFullYear(),
        month: moved.getUTCMonth() + 1,
        day: moved.getUTCDate(),
    };
};

const weekdayOf = (date: LocalDate): number =>
    new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();

const isoDate = (date: LocalDate): string =>
    `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;

interface Window {
    readonly startMs: number;
    readonly endMs: number;
}

const windowFor = (calendar: BusinessCalendar, date: LocalDate): Window | null => {
    if (!calendar.workingDays.includes(weekdayOf(date) as never)) return null;
    const key = isoDate(date);
    if (calendar.holidays.some((holiday) => holiday.date === key)) return null;
    return {
        startMs: instantOf(calendar.timeZone, date, calendar.dayStartMinute),
        endMs: instantOf(calendar.timeZone, date, calendar.dayEndMinute),
    };
};

const assertUsable = (calendar: BusinessCalendar): void => {
    if (calendar.workingDays.length === 0) {
        throw new BusinessClockError("The calendar has no working day.");
    }
    if (calendar.dayEndMinute <= calendar.dayStartMinute) {
        throw new BusinessClockError("The working day must end after it starts.");
    }
};

/** True when `at` falls inside an open working window (start inclusive, end exclusive). */
export const isBusinessTime = (at: Date, calendar: BusinessCalendar): boolean => {
    assertUsable(calendar);
    const window = windowFor(calendar, localDateOf(calendar.timeZone, at.getTime()));
    return window !== null && at.getTime() >= window.startMs && at.getTime() < window.endMs;
};

/**
 * The instant that is `minutes` of business time after `from`. A request that starts outside
 * working hours begins counting at the next opening; `minutes = 0` returns `from` when it is
 * inside working hours and the next opening otherwise. Landing exactly on closing time returns
 * the closing instant of that day, not the next morning.
 */
export const addBusinessMinutes = (
    from: Date,
    minutes: number,
    calendar: BusinessCalendar,
): Date => {
    assertUsable(calendar);
    if (!Number.isInteger(minutes) || minutes < 0) {
        throw new BusinessClockError("Business minutes must be a non-negative integer.");
    }

    let remainingMs = minutes * minute_ms;
    let cursorMs = from.getTime();
    let date = localDateOf(calendar.timeZone, cursorMs);

    for (let walked = 0; walked <= business_clock_horizon_days; walked += 1) {
        const window = windowFor(calendar, date);
        if (window !== null && cursorMs < window.endMs) {
            const startMs = Math.max(cursorMs, window.startMs);
            if (remainingMs === 0) return new Date(startMs);
            const availableMs = window.endMs - startMs;
            if (remainingMs <= availableMs) return new Date(startMs + remainingMs);
            remainingMs -= availableMs;
        }
        date = addDays(date, 1);
        cursorMs = Number.NEGATIVE_INFINITY;
    }
    throw new BusinessClockError("No business time was found within the planning horizon.");
};

/** Business minutes between two instants (zero when `to` is not after `from`). */
export const businessMinutesBetween = (
    from: Date,
    to: Date,
    calendar: BusinessCalendar,
): number => {
    assertUsable(calendar);
    const fromMs = from.getTime();
    const toMs = to.getTime();
    if (toMs <= fromMs) return 0;

    let totalMs = 0;
    let date = localDateOf(calendar.timeZone, fromMs);
    const last = localDateOf(calendar.timeZone, toMs);
    const lastKey = isoDate(last);

    for (let walked = 0; walked <= business_clock_horizon_days; walked += 1) {
        const window = windowFor(calendar, date);
        if (window !== null) {
            const overlap = Math.min(toMs, window.endMs) - Math.max(fromMs, window.startMs);
            if (overlap > 0) totalMs += overlap;
        }
        if (isoDate(date) === lastKey) return Math.floor(totalMs / minute_ms);
        date = addDays(date, 1);
    }
    throw new BusinessClockError("The interval is longer than the planning horizon.");
};
