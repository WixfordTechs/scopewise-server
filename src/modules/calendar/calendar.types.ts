import type { Weekday } from "@modules/calendar/calendar.constants.js";

export interface CalendarHoliday {
    /** Local calendar date, `YYYY-MM-DD`. The whole day is closed. */
    readonly date: string;
    readonly label: string;
}

/** The pure input of the business clock; no database or request type leaks into it. */
export interface BusinessCalendar {
    /** IANA zone the working hours are expressed in. */
    readonly timeZone: string;
    readonly workingDays: readonly Weekday[];
    /** Minutes after local midnight; `dayStartMinute < dayEndMinute`. */
    readonly dayStartMinute: number;
    readonly dayEndMinute: number;
    readonly holidays: readonly CalendarHoliday[];
}
